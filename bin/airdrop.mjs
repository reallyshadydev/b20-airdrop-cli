#!/usr/bin/env node
/**
 * B20 / ERC-20 airdrop CLI — config REQUIRED in .env.
 * Handles gas-limit batches, underpriced replacements, and resume.
 */

import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { resolve, dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  formatUnits,
  getAddress,
  http,
  isAddress,
  parseUnits,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const ENV_PATH = join(ROOT, ".env");
const PROGRESS_PATH = join(ROOT, ".airdrop-progress.json");

const DISPERSE = "0xD152f549545093347A162Dce210e7293f1452150";
const MIN_CHUNK = 40;
const MAX_CHUNK = 200;
const DEFAULT_CHUNK = 120;

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
};

const ok = (s) => console.log(`${c.green}✓${c.reset} ${s}`);
const fail = (s) => console.log(`${c.red}✗${c.reset} ${s}`);
const info = (s) => console.log(`${c.dim}  ${s}${c.reset}`);
const warn = (s) => console.log(`${c.yellow}!${c.reset} ${s}`);

const erc20Abi = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] },
];

const disperseAbi = [
  {
    type: "function",
    name: "disperseToken",
    stateMutability: "nonpayable",
    inputs: [
      { name: "token", type: "address" },
      { name: "recipients", type: "address[]" },
      { name: "values", type: "uint256[]" },
    ],
    outputs: [],
  },
];

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--yes" || a === "-y") flags.yes = true;
    else if (a === "--fresh") flags.fresh = true;
    else if (a === "--start-index" && argv[i + 1]) {
      flags.startIndex = Number(argv[++i]);
    }
  }
  return flags;
}

function usage() {
  console.log(`
${c.bold}Base Token Airdrop CLI${c.reset}

  cp .env.example .env   # fill ALL required fields
  ./start
  ./start --yes          # no confirm prompt
  ./start --yes --fresh  # ignore saved progress (start from 0)

Required .env: PRIVATE_KEY, ALCHEMY_API_KEY, TOKEN_ADDRESS,
               CSV_PATH, CHUNK_SIZE, CHAIN
`);
}

function errMsg(err) {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  if (err instanceof Error) {
    const e = /** @type {Error & { shortMessage?: string; details?: string; cause?: unknown }} */ (
      err
    );
    const parts = [e.shortMessage, e.message, e.details].filter(
      (p) => typeof p === "string" && p.length && p !== "[object Object]",
    );
    if (e.cause) {
      const cmsg = errMsg(e.cause);
      if (cmsg && !parts.some((p) => p.includes(cmsg))) parts.push(cmsg);
    }
    // Prefer the most specific line
    const under = parts.find((p) => /underpriced|nonce|replacement/i.test(p));
    if (under) return under;
    return parts[0] || err.message || "Error";
  }
  if (typeof err === "object") {
    const o = /** @type {Record<string, unknown>} */ (err);
    for (const k of ["shortMessage", "details", "message", "reason"]) {
      if (typeof o[k] === "string" && o[k]) return /** @type {string} */ (o[k]);
    }
  }
  return String(err);
}

function loadEnvOrDie() {
  if (!existsSync(ENV_PATH)) {
    throw new Error(
      `Missing .env\n\n  cd ${ROOT}\n  cp .env.example .env\n  # fill all fields\n`,
    );
  }
  dotenv.config({ path: ENV_PATH });

  const required = [
    "PRIVATE_KEY",
    "ALCHEMY_API_KEY",
    "TOKEN_ADDRESS",
    "CSV_PATH",
    "CHUNK_SIZE",
    "CHAIN",
  ];
  const missing = [];
  const placeholders = [];
  for (const key of required) {
    const v = (process.env[key] || "").trim();
    if (!v) missing.push(key);
    else if (
      /your_|_here|example|change.?me|xxx|TODO/i.test(v) ||
      v === "0x_your_private_key_here"
    ) {
      placeholders.push(key);
    }
  }
  if (missing.length) {
    throw new Error(`Missing in .env:\n  ${missing.join("\n  ")}`);
  }
  if (placeholders.length) {
    throw new Error(`Replace placeholders in .env:\n  ${placeholders.join("\n  ")}`);
  }

  let privateKey = process.env.PRIVATE_KEY.trim();
  if (!privateKey.startsWith("0x")) privateKey = `0x${privateKey}`;
  if (privateKey.length < 66) throw new Error("PRIVATE_KEY too short");

  const alchemyKey = process.env.ALCHEMY_API_KEY.trim();
  const token = process.env.TOKEN_ADDRESS.trim();
  if (!isAddress(token)) throw new Error(`Bad TOKEN_ADDRESS: ${token}`);

  let csvPath = process.env.CSV_PATH.trim().replace(/^["']|["']$/g, "");
  csvPath = resolve(ROOT, csvPath);
  if (!existsSync(csvPath)) throw new Error(`CSV not found: ${csvPath}`);

  let chunkSize = Number(process.env.CHUNK_SIZE);
  if (!Number.isFinite(chunkSize) || chunkSize < 1) chunkSize = DEFAULT_CHUNK;
  chunkSize = Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, Math.floor(chunkSize)));

  const chainName = process.env.CHAIN.trim().toLowerCase();
  if (chainName !== "base" && chainName !== "base-sepolia") {
    throw new Error(`CHAIN must be base or base-sepolia`);
  }

  const startIndexEnv = process.env.START_INDEX;
  const startIndex =
    startIndexEnv != null && startIndexEnv !== ""
      ? Math.max(0, Number(startIndexEnv))
      : null;

  return {
    privateKey,
    alchemyKey,
    token: getAddress(token),
    csvPath,
    chunkSize,
    chainName,
    startIndex,
  };
}

function jobId(token, csvPath, wallet) {
  return createHash("sha256")
    .update(`${token}:${csvPath}:${wallet}`)
    .digest("hex")
    .slice(0, 16);
}

function loadProgress(id) {
  try {
    if (!existsSync(PROGRESS_PATH)) return null;
    const p = JSON.parse(readFileSync(PROGRESS_PATH, "utf8"));
    if (p.id === id && typeof p.nextIndex === "number") return p;
  } catch {
    /* ignore */
  }
  return null;
}

function saveProgress(id, nextIndex, sent, batchNum) {
  writeFileSync(
    PROGRESS_PATH,
    JSON.stringify(
      { id, nextIndex, sent, batchNum, updatedAt: new Date().toISOString() },
      null,
      2,
    ),
  );
}

function clearProgress() {
  try {
    if (existsSync(PROGRESS_PATH)) unlinkSync(PROGRESS_PATH);
  } catch {
    /* ignore */
  }
}

function parseCsv(text, decimals) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  const out = [];
  const errors = [];
  const seen = new Map();
  let duplicates = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && !line.startsWith("0x")) {
      const first = (line.split(/[,;\t\s]+/)[0] || "").toLowerCase();
      if (["address", "wallet", "recipient", "to"].includes(first)) continue;
    }
    const parts = line.split(/[,;\t\s]+/).filter(Boolean);
    const addrRaw = parts[0]?.replace(/^["']|["']$/g, "");
    const amountStr = parts[1]?.replace(/^["']|["']$/g, "");
    if (!addrRaw || !isAddress(addrRaw)) {
      errors.push(`Line ${i + 1}: bad address`);
      continue;
    }
    if (!amountStr) {
      errors.push(`Line ${i + 1}: missing amount`);
      continue;
    }
    let amount;
    try {
      amount = parseUnits(amountStr.replace(/,/g, ""), decimals);
    } catch {
      errors.push(`Line ${i + 1}: bad amount`);
      continue;
    }
    if (amount <= 0n) {
      errors.push(`Line ${i + 1}: amount must be > 0`);
      continue;
    }
    const address = getAddress(addrRaw);
    const key = address.toLowerCase();
    if (seen.has(key)) {
      duplicates += 1;
      out[seen.get(key)].amount += amount;
      continue;
    }
    seen.set(key, out.length);
    out.push({ address, amount });
  }
  return { recipients: out, errors, duplicates };
}

function isGasError(msg) {
  return /out of gas|gas required exceeds|exceeds max transaction gas|max transaction gas|gas limit/i.test(
    msg,
  );
}

function isUnderpriced(msg) {
  return /underpriced|replacement transaction|nonce too low|already known|already imported/i.test(
    msg,
  );
}

function progressBar(done, total, width = 28) {
  const pct = total === 0 ? 1 : done / total;
  const fill = Math.round(pct * width);
  return `[${"█".repeat(fill)}${"░".repeat(width - fill)}] ${done}/${total} (${Math.round(pct * 100)}%)`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Build fee fields with optional bump (for underpriced retries).
 * @param {import('viem').PublicClient} publicClient
 * @param {number} bump  e.g. 1, 1.25, 1.5, 2
 */
async function feeFields(publicClient, bump = 1) {
  const fees = await publicClient.estimateFeesPerGas();
  let maxFee = fees.maxFeePerGas ?? fees.gasPrice ?? parseUnits("0.05", 9);
  let maxPri =
    fees.maxPriorityFeePerGas ??
    (maxFee > 1_000_000n ? maxFee / 10n : 1_000_000n);

  // Apply bump as percent (bump 1.25 => *125/100)
  const mult = BigInt(Math.round(bump * 100));
  maxFee = (maxFee * mult) / 100n;
  maxPri = (maxPri * mult) / 100n;

  // Floors so Base never sees 0 priority
  if (maxPri < 100_000n) maxPri = 100_000n;
  if (maxFee < maxPri) maxFee = maxPri * 2n;

  return {
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: maxPri,
  };
}

/**
 * Send contract write with retries for underpriced / RPC flukes.
 */
async function writeWithRetry(params) {
  const {
    walletClient,
    publicClient,
    address,
    abi,
    functionName,
    args,
    account,
    gas,
    label,
  } = params;

  const maxAttempts = 6;
  let lastErr;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // Fresh pending nonce every attempt
      const nonce = await publicClient.getTransactionCount({
        address: account.address,
        blockTag: "pending",
      });
      const bump = 1 + (attempt - 1) * 0.35; // 1x, 1.35x, 1.7x, …
      const fees = await feeFields(publicClient, bump);

      const hash = await walletClient.writeContract({
        address,
        abi,
        functionName,
        args,
        account,
        gas,
        nonce,
        ...fees,
      });

      const rec = await publicClient.waitForTransactionReceipt({
        hash,
        timeout: 180_000,
        confirmations: 1,
      });
      if (rec.status === "reverted") {
        throw new Error(`${label || functionName} reverted on-chain`);
      }
      return hash;
    } catch (err) {
      lastErr = err;
      const msg = errMsg(err);
      if (isUnderpriced(msg) && attempt < maxAttempts) {
        warn(
          `${label || "tx"} underpriced / nonce busy — retry ${attempt + 1}/${maxAttempts} with higher fees…`,
        );
        await sleep(1500 * attempt);
        continue;
      }
      if (/Missing or invalid parameters/i.test(msg) && attempt < maxAttempts) {
        warn(`RPC rejected params — retry ${attempt + 1}/${maxAttempts}…`);
        await sleep(2000 * attempt);
        continue;
      }
      throw new Error(msg);
    }
  }
  throw new Error(errMsg(lastErr));
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    usage();
    process.exit(0);
  }

  console.log(`
${c.bold}${c.magenta}╔══════════════════════════════════════════╗
║     Base Token Airdrop CLI               ║
╚══════════════════════════════════════════╝${c.reset}
`);

  const cfg = loadEnvOrDie();
  const chain = cfg.chainName === "base-sepolia" ? baseSepolia : base;
  const rpcUrl =
    cfg.chainName === "base-sepolia"
      ? `https://base-sepolia.g.alchemy.com/v2/${cfg.alchemyKey}`
      : `https://base-mainnet.g.alchemy.com/v2/${cfg.alchemyKey}`;

  let account;
  try {
    account = privateKeyToAccount(/** @type {`0x${string}`} */ (cfg.privateKey));
  } catch {
    throw new Error("PRIVATE_KEY in .env is invalid.");
  }

  const publicClient = createPublicClient({
    chain,
    transport: http(rpcUrl, { timeout: 60_000, retryCount: 3 }),
  });
  const walletClient = createWalletClient({
    account,
    chain,
    transport: http(rpcUrl, { timeout: 60_000, retryCount: 3 }),
  });

  console.log(`${c.bold}Config (from .env)${c.reset}`);
  info(`Network   ${chain.name} (${chain.id})`);
  info(`Wallet    ${account.address}`);
  info(`Token     ${cfg.token}`);
  info(`CSV       ${cfg.csvPath}`);
  info(`Chunk     ${cfg.chunkSize} recipients / batch`);
  info(`RPC       Alchemy …${cfg.alchemyKey.slice(-4)}`);
  console.log("");

  process.stdout.write(`${c.dim}Connecting…${c.reset} `);
  try {
    const block = await publicClient.getBlockNumber();
    console.log(`${c.green}ok${c.reset} (block ${block})`);
  } catch {
    console.log(`${c.red}failed${c.reset}`);
    throw new Error(
      "Cannot reach Base via Alchemy. Check ALCHEMY_API_KEY and Base network.",
    );
  }

  process.stdout.write(`${c.dim}Loading token…${c.reset} `);
  let name, symbol, decimals, balance, ethBal;
  try {
    [name, symbol, decimals, balance, ethBal] = await Promise.all([
      publicClient.readContract({
        address: cfg.token,
        abi: erc20Abi,
        functionName: "name",
      }),
      publicClient.readContract({
        address: cfg.token,
        abi: erc20Abi,
        functionName: "symbol",
      }),
      publicClient.readContract({
        address: cfg.token,
        abi: erc20Abi,
        functionName: "decimals",
      }),
      publicClient.readContract({
        address: cfg.token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      }),
      publicClient.getBalance({ address: account.address }),
    ]);
  } catch {
    console.log(`${c.red}failed${c.reset}`);
    throw new Error("Cannot read TOKEN_ADDRESS on this chain.");
  }
  console.log(`${c.green}ok${c.reset}`);

  const dec = Number(decimals);
  const csvText = readFileSync(cfg.csvPath, "utf8");
  const { recipients, errors, duplicates } = parseCsv(csvText, dec);

  if (recipients.length === 0) {
    throw new Error(
      `No valid recipients.${errors[0] ? " " + errors[0] : ""}`,
    );
  }
  if (errors.length) {
    warn(`${errors.length} bad CSV line(s) skipped`);
  }

  const id = jobId(cfg.token, cfg.csvPath, account.address);
  let startIndex = 0;
  if (flags.fresh) {
    clearProgress();
  } else if (flags.startIndex != null && Number.isFinite(flags.startIndex)) {
    startIndex = Math.max(0, Math.floor(flags.startIndex));
  } else if (cfg.startIndex != null && Number.isFinite(cfg.startIndex)) {
    startIndex = Math.floor(cfg.startIndex);
  } else {
    const prog = loadProgress(id);
    if (prog && prog.nextIndex > 0 && prog.nextIndex < recipients.length) {
      startIndex = prog.nextIndex;
      warn(
        `Resuming from recipient #${startIndex + 1} (saved progress). Use --fresh to restart from 0.`,
      );
    }
  }
  if (startIndex >= recipients.length) {
    ok("Already complete according to progress file.");
    clearProgress();
    process.exit(0);
  }

  const remaining = recipients.slice(startIndex);
  const totalRemaining = remaining.reduce((s, r) => s + r.amount, 0n);
  const totalAll = recipients.reduce((s, r) => s + r.amount, 0n);
  const batches = Math.ceil(remaining.length / cfg.chunkSize);

  console.log(`
${c.bold}Ready${c.reset}
  Token       ${name} (${symbol})
  Balance     ${formatUnits(balance, dec)} ${symbol}
  ETH (gas)   ${formatUnits(ethBal, 18)} ETH
  Recipients  ${recipients.length}${duplicates ? ` (${duplicates} merged)` : ""}
  Already OK  first ${startIndex} (skip)
  Remaining   ${remaining.length} · ${formatUnits(totalRemaining, dec)} ${symbol}
  Batches     ${batches} × up to ${cfg.chunkSize}
  CSV         ${basename(cfg.csvPath)}
`);

  if (balance < totalRemaining) {
    throw new Error(
      `Insufficient ${symbol} for remaining: need ${formatUnits(totalRemaining, dec)}, have ${formatUnits(balance, dec)}`,
    );
  }
  if (ethBal === 0n) throw new Error("Wallet has 0 ETH for gas.");

  if (!flags.yes) {
    const rl = createInterface({ input, output });
    try {
      const ans = (
        await rl.question(`  ${c.bold}Type YES to continue:${c.reset} `)
      )
        .trim()
        .toUpperCase();
      if (ans !== "YES") {
        console.log("Cancelled.");
        process.exit(0);
      }
    } finally {
      rl.close();
    }
  }

  // Approve for full remaining (or full total — max is fine)
  const allowance = await publicClient.readContract({
    address: cfg.token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account.address, DISPERSE],
  });

  if (allowance < totalRemaining) {
    process.stdout.write("  Approving multi-send… ");
    const max = 2n ** 256n - 1n;
    try {
      const hash = await writeWithRetry({
        walletClient,
        publicClient,
        address: cfg.token,
        abi: erc20Abi,
        functionName: "approve",
        args: [DISPERSE, max],
        account,
        gas: 100_000n,
        label: "approve",
      });
      console.log(`${c.green}done${c.reset}`);
      info(`https://basescan.org/tx/${hash}`);
    } catch (e) {
      // USDT-style: reset then approve
      if (allowance > 0n) {
        warn("Resetting allowance to 0…");
        await writeWithRetry({
          walletClient,
          publicClient,
          address: cfg.token,
          abi: erc20Abi,
          functionName: "approve",
          args: [DISPERSE, 0n],
          account,
          gas: 80_000n,
          label: "approve-reset",
        });
        const hash = await writeWithRetry({
          walletClient,
          publicClient,
          address: cfg.token,
          abi: erc20Abi,
          functionName: "approve",
          args: [DISPERSE, max],
          account,
          gas: 100_000n,
          label: "approve",
        });
        console.log(`${c.green}done${c.reset}`);
        info(`https://basescan.org/tx/${hash}`);
      } else {
        throw e;
      }
    }
  } else {
    ok("Allowance already set");
  }

  // Brief pause so nonce settles after approve
  await sleep(2000);

  let sent = startIndex;
  let batchNum = 0;
  let i = startIndex;
  let size = cfg.chunkSize;
  const t0 = Date.now();

  console.log(`\n${c.bold}Sending…${c.reset}\n`);

  while (i < recipients.length) {
    const slice = recipients.slice(i, i + size);
    batchNum += 1;
    process.stdout.write(
      `  ${progressBar(sent, recipients.length)} batch ${batchNum} (${slice.length})… `,
    );

    try {
      let gas;
      try {
        const est = await publicClient.estimateContractGas({
          address: DISPERSE,
          abi: disperseAbi,
          functionName: "disperseToken",
          account: account.address,
          args: [
            cfg.token,
            slice.map((r) => r.address),
            slice.map((r) => r.amount),
          ],
        });
        gas = (est * 130n) / 100n;
      } catch {
        gas = 500_000n + BigInt(slice.length) * 60_000n;
      }

      const hash = await writeWithRetry({
        walletClient,
        publicClient,
        address: DISPERSE,
        abi: disperseAbi,
        functionName: "disperseToken",
        args: [
          cfg.token,
          slice.map((r) => r.address),
          slice.map((r) => r.amount),
        ],
        account,
        gas,
        label: `batch ${batchNum}`,
      });

      sent += slice.length;
      i += slice.length;
      saveProgress(id, i, sent, batchNum);
      console.log(`${c.green}ok${c.reset}`);
      info(`https://basescan.org/tx/${hash}`);

      // Avoid replacement underpriced: wait for next nonce slot to clear
      await sleep(2500);
    } catch (err) {
      const msg = errMsg(err);
      if (isGasError(msg) && slice.length > MIN_CHUNK) {
        size = Math.max(MIN_CHUNK, Math.floor(slice.length / 2));
        console.log(`${c.yellow}gas limit → chunk ${size}${c.reset}`);
        batchNum -= 1;
        continue;
      }
      console.log(`${c.red}failed${c.reset}`);
      saveProgress(id, i, sent, batchNum);
      throw new Error(
        `${msg}\n\nProgress saved at recipient index ${i}. Re-run:\n  ./start --yes\n(to resume). Or ./start --yes --fresh to restart from 0.`,
      );
    }
  }

  clearProgress();
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`
${c.green}${c.bold}Done!${c.reset}
  Sent to   ${sent} wallets (of ${recipients.length})
  Token     ${symbol}
  Batches   ${batchNum}
  Time      ${secs}s
  Total     ${formatUnits(totalAll, dec)} ${symbol} (full list)
  Wallet    https://basescan.org/address/${account.address}
`);
}

main().catch((err) => {
  console.log("");
  fail(err instanceof Error ? err.message : String(err));
  console.log(`
${c.dim}Tips:
  · "underpriced" → fixed: re-run ./start --yes (resumes + higher fees)
  · Double-send risk: progress file skips already-sent rows
  · Restart from zero: ./start --yes --fresh
  · Need more ETH for gas on Base${c.reset}
`);
  process.exit(1);
});
