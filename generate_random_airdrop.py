#!/usr/bin/env python3
"""
Interactive helper:
  1) How many wallets?
  2) Total token amount to split randomly?
  → Writes:
     - wallets-N.csv        (index, address, private_key)  SECRET
     - airdrop-random.csv   (address, amount) for the CLI
"""

from __future__ import annotations

import csv
import secrets
import sys
from decimal import Decimal, ROUND_DOWN, getcontext
from pathlib import Path

getcontext().prec = 50

OUT_DIR = Path(__file__).resolve().parent


def ask_int(prompt: str, default: int | None = None, min_v: int = 1, max_v: int = 100_000) -> int:
    while True:
        suffix = f" [{default}]" if default is not None else ""
        raw = input(f"{prompt}{suffix}: ").strip()
        if not raw and default is not None:
            return default
        try:
            n = int(raw.replace(",", ""))
            if n < min_v or n > max_v:
                print(f"  Enter a number between {min_v} and {max_v}.")
                continue
            return n
        except ValueError:
            print("  Enter a whole number.")


def ask_amount(prompt: str, default: str | None = None) -> Decimal:
    while True:
        suffix = f" [{default}]" if default is not None else ""
        raw = input(f"{prompt}{suffix}: ").strip().replace(",", "")
        if not raw and default is not None:
            raw = default
        try:
            d = Decimal(raw)
            if d <= 0:
                print("  Amount must be > 0.")
                continue
            return d
        except Exception:
            print("  Enter a number (e.g. 100000 or 1000.5).")


def ask_decimals(prompt: str = "Token decimals", default: int = 18) -> int:
    while True:
        raw = input(f"{prompt} [{default}]: ").strip()
        if not raw:
            return default
        try:
            n = int(raw)
            if 0 <= n <= 18:
                return n
            print("  Use 0–18.")
        except ValueError:
            print("  Enter an integer.")


def generate_wallet() -> tuple[str, str]:
    """Return (address, private_key_hex with 0x)."""
    try:
        from eth_account import Account
    except ImportError:
        print(
            "\nMissing package. Install once:\n"
            "  python3 -m pip install eth-account\n"
            "or:\n"
            "  /Users/dan/b20-airdrop/.venv-wallets/bin/pip install eth-account\n"
        )
        sys.exit(1)

    acct = Account.create()
    key = acct.key.hex()
    if not key.startswith("0x"):
        key = "0x" + key
    return acct.address, key


def random_amounts(n: int, total: Decimal, decimals: int) -> list[Decimal]:
    """
    Random positive amounts that sum exactly to `total`.
    Uses integer units of 10^-decimals for exact sum.
    """
    if n < 1:
        return []
    scale = Decimal(10) ** decimals
    total_units = int((total * scale).to_integral_value(rounding=ROUND_DOWN))
    if total_units < n:
        raise ValueError(
            f"Total too small for {n} wallets at {decimals} decimals "
            f"(need at least {n / int(scale)} tokens so each gets a non-zero crumb)."
        )

    # Random weights → proportional units, then fix remainder
    weights = [secrets.randbelow(10_000_000) + 1 for _ in range(n)]
    wsum = sum(weights)
    # Leave 1 unit minimum per wallet from the pool
    pool = total_units - n
    raw = [1 + (pool * w) // wsum for w in weights]
    allocated = sum(raw)
    rem = total_units - allocated

    # Sprinkle remainder randomly
    for _ in range(abs(rem)):
        i = secrets.randbelow(n)
        if rem > 0:
            raw[i] += 1
            rem -= 1
        else:
            # shouldn't happen often
            if raw[i] > 1:
                raw[i] -= 1
                rem += 1

    # Final fix if still off
    while sum(raw) < total_units:
        raw[secrets.randbelow(n)] += 1
    while sum(raw) > total_units:
        i = secrets.randbelow(n)
        if raw[i] > 1:
            raw[i] -= 1

    amounts = [Decimal(u) / scale for u in raw]
    assert sum(amounts) == Decimal(total_units) / scale
    return amounts


def fmt_amount(d: Decimal, decimals: int) -> str:
    # Trim trailing zeros but keep enough precision
    q = Decimal(10) ** -decimals
    d = d.quantize(q, rounding=ROUND_DOWN)
    s = format(d, "f")
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return s or "0"


def main() -> None:
    print(
        """
╔══════════════════════════════════════════╗
║  Random wallets + random amount split    ║
╚══════════════════════════════════════════╝
"""
    )

    n = ask_int("How many wallets (and keys) do you want?", default=1000, min_v=1, max_v=50_000)
    total = ask_amount("Total token amount to randomly split", default="100000")
    decimals = ask_decimals("Token decimals (most tokens use 18)", default=18)

    print(f"\nGenerating {n} wallets…")
    wallets: list[tuple[str, str]] = []
    for i in range(n):
        wallets.append(generate_wallet())
        if (i + 1) % 100 == 0 or i + 1 == n:
            print(f"  {i + 1}/{n}")

    print("Splitting amounts randomly…")
    amounts = random_amounts(n, total, decimals)

    # Filenames
    wallets_path = OUT_DIR / f"wallets-{n}.csv"
    airdrop_path = OUT_DIR / f"airdrop-{fmt_amount(total, 0)}-random-{n}.csv".replace(
        ".0-", "-"
    )
    # cleaner name
    total_label = fmt_amount(total, min(decimals, 6)).replace(".", "p")
    airdrop_path = OUT_DIR / f"airdrop-{total_label}-random-{n}.csv"

    if wallets_path.exists() or airdrop_path.exists():
        ans = input("\nOutput file(s) already exist. Overwrite? [y/N]: ").strip().lower()
        if ans not in ("y", "yes"):
            print("Cancelled.")
            sys.exit(0)

    with wallets_path.open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["index", "address", "private_key"])
        for i, (addr, key) in enumerate(wallets, 1):
            w.writerow([i, addr, key])

    with airdrop_path.open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["address", "amount"])
        for (addr, _key), amt in zip(wallets, amounts):
            w.writerow([addr, fmt_amount(amt, decimals)])

    # chmod 600 on wallets file if possible
    try:
        wallets_path.chmod(0o600)
    except OSError:
        pass

    amts_sorted = sorted(amounts)
    print(
        f"""
Done.

  Wallets + keys  →  {wallets_path}
                     (SECRET — do not share or commit)

  Airdrop CSV     →  {airdrop_path}
                     (safe for ./start — no private keys)

  Wallets         {n}
  Total           {fmt_amount(sum(amounts), decimals)}
  Min amount      {fmt_amount(amts_sorted[0], decimals)}
  Max amount      {fmt_amount(amts_sorted[-1], decimals)}
  Avg amount      {fmt_amount(sum(amounts) / n, decimals)}

To airdrop with the CLI, set in .env:
  CSV_PATH=./{airdrop_path.name}
  TOKEN_ADDRESS=0x...
  then run:  ./start
"""
    )


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nCancelled.")
        sys.exit(1)
    except Exception as e:
        print(f"\nError: {e}")
        sys.exit(1)
