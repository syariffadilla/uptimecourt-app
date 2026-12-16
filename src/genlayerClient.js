import { createAccount, createClient, generatePrivateKey } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { TransactionStatus } from "genlayer-js/types";

export const DEFAULT_CONTRACT_ADDRESS = "0xeC0669C63bc859EDAdBE11DF2a09e60573b0FeCa";
export const STUDIO_RPC = "https://studio.genlayer.com/api";
export const EXPLORER_BASE = "https://explorer-studio.genlayer.com";
const SESSION_KEY_STORAGE = "gl_sla_session_pk_v1";

export function createReadClient() {
  return createClient({
    chain: studionet,
    endpoint: STUDIO_RPC,
  });
}

export function getOrCreateSessionAccount(role = "client") {
  const storageKey = `${SESSION_KEY_STORAGE}_${role}`;
  let pk = localStorage.getItem(storageKey);
  if (!pk) {
    pk = generatePrivateKey();
    localStorage.setItem(storageKey, pk);
  }
  return createAccount(pk);
}

export async function fundStudionetAddress(address) {
  const res = await fetch(STUDIO_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "sim_fundAccount",
      params: [address, "1000000000000000000"],
    }),
  });
  const data = await res.json();
  if (data.error) {
    throw new Error(data.error.message || "Studionet faucet failed");
  }
  return data.result;
}

export async function connectBrowserWallet() {
  if (!window.ethereum) {
    throw new Error("No EVM browser wallet detected (install MetaMask or Rabby).");
  }
  const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
  const address = accounts[0];
  try {
    await window.ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: "0xf22f" }], // 61999
    });
  } catch (err) {
    if (err.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0xf22f",
            chainName: "GenLayer Studio",
            rpcUrls: [STUDIO_RPC],
            nativeCurrency: { name: "GEN", symbol: "GEN", decimals: 18 },
            blockExplorerUrls: [EXPLORER_BASE],
          },
        ],
      });
    }
  }
  return address;
}

export function normalizeGenLayerResult(val) {
  if (val instanceof Map) {
    const obj = {};
    for (const [k, v] of val.entries()) {
      obj[k] = normalizeGenLayerResult(v);
    }
    return obj;
  }
  if (Array.isArray(val)) {
    return val.map(normalizeGenLayerResult);
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  return val;
}

export async function readContractView(contractAddress, functionName, args = []) {
  const client = createReadClient();
  const raw = await client.readContract({
    address: contractAddress,
    functionName,
    args,
  });
  return normalizeGenLayerResult(raw);
}

export async function executeWriteWithLifecycle({
  contractAddress,
  walletMode,
  walletAddress,
  sessionAccount,
  functionName,
  args,
  onStage,
}) {
  const account = walletMode === "browser" ? walletAddress : sessionAccount;
  if (!account) {
    throw new Error("Connect a browser wallet or activate a Studionet session wallet first.");
  }

  onStage("preparing", `Preparing ${functionName}(...) on GenLayer Studio...`, null);

  const client = createClient({
    chain: studionet,
    endpoint: STUDIO_RPC,
    account,
  });

  if (walletMode === "session") {
    try {
      await fundStudionetAddress(account.address);
    } catch {
      // Non-fatal if already funded or rate-limited
    }
  }

  onStage("signing", `Submitting ${functionName} transaction...`, null);
  const txHash = await client.writeContract({
    address: contractAddress,
    functionName,
    args,
    value: 0n,
  });

  onStage(
    "waiting",
    `Transaction submitted. Waiting for GenLayer validator consensus & acceptance...`,
    txHash
  );

  const receipt = await client.waitForTransactionReceipt({
    hash: txHash,
    status: TransactionStatus.ACCEPTED,
    retries: 40,
    interval: 3000,
  });

  onStage("finalized", `Transaction accepted by GenLayer consensus!`, txHash, receipt);
  return { txHash, receipt };
}
