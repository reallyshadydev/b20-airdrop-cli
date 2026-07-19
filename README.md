# Base Token Airdrop CLI

Airdrop B20 / ERC-20 tokens on **Base**.  
**All settings come from `.env` — nothing is optional.**

---

## Setup (once)

```bash
cd ~/b20-airdrop-cli
cp .env.example .env
```

Edit **`.env`** and fill **every** field:

```env
PRIVATE_KEY=0x...
ALCHEMY_API_KEY=...
TOKEN_ADDRESS=0xb200000000000000000000547c59fd94e0321201
CSV_PATH=./airdrop-addresses-1000.csv
CHUNK_SIZE=120
CHAIN=base
```

| Variable | Required | Meaning |
| --- | --- | --- |
| `PRIVATE_KEY` | **yes** | Wallet that holds tokens + pays gas |
| `ALCHEMY_API_KEY` | **yes** | Alchemy Base RPC key |
| `TOKEN_ADDRESS` | **yes** | Token contract |
| `CSV_PATH` | **yes** | Recipients file |
| `CHUNK_SIZE` | **yes** | Wallets per multi-send (use `120` on Base) |
| `CHAIN` | **yes** | `base` (or `base-sepolia`) |

If anything is missing or still a placeholder, the CLI **exits with an error**.

---

## Run

```bash
./start
```

Or:

```bash
node bin/airdrop.mjs
```

Skip the final YES prompt:

```bash
./start --yes
```

### Resume after a failed batch

Progress is saved automatically. Just run again:

```bash
./start --yes
```

It continues from the last successful recipient (won’t double-send).

Restart from the beginning:

```bash
./start --yes --fresh
```

**Mac:** double-click `airdrop.command`  
**Windows:** double-click `start.bat`

---

## CSV

```csv
address,amount
0xabc...,1
0xdef...,2
```

See `airdrop-addresses-1000.csv` / `recipients.example.csv`.

### Generate random wallets + random amounts

```bash
cd ~/b20-airdrop-cli
python3 generate_random_airdrop.py
# or: /Users/dan/b20-airdrop/.venv-wallets/bin/python generate_random_airdrop.py
```

It asks:

1. How many wallets (and keys)?  
2. Total tokens to randomly split?  
3. Token decimals (default 18)  

Writes:

| File | Contents |
| --- | --- |
| `wallets-N.csv` | address + **private keys** (keep secret) |
| `airdrop-…-random-N.csv` | address,amount for `./start` |

Then set `CSV_PATH=./airdrop-….csv` in `.env` and run `./start`.

If `eth_account` is missing:

```bash
python3 -m pip install eth-account
# or use the project venv:
# /Users/dan/b20-airdrop/.venv-wallets/bin/python generate_random_airdrop.py
```

---

## What it does

1. Loads **only** from `.env`  
2. Checks balance + ETH for gas  
3. Approves disperse multi-send (once)  
4. Sends batches of `CHUNK_SIZE` (you pay gas)  
5. Auto-shrinks batch if Base gas limit is hit  

---

## Safety

- Never commit `.env`  
- Use a dedicated hot wallet for airdrops  
- Private key never leaves your machine  

---

## If `node: command not found`

```bash
eval "$(/opt/homebrew/bin/brew shellenv)"
# or install: https://nodejs.org
```
