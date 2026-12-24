// Read-only helper: builds an unsigned setPrimaryName intent body for `coupon`.
// Never accepts, reads, stores, or prints any private key, and never submits writes.
const DEFAULT_ORIGIN = "https://poadomains.link";
const DEFAULT_OWNER = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
const DEFAULT_NAME = "coupon";

export async function preparePrimaryPacket({
  origin = DEFAULT_ORIGIN,
  owner = DEFAULT_OWNER,
  name = DEFAULT_NAME,
  ttlSeconds = 3600,
  fetchImpl = fetch,
} = {}) {
  const base = origin.replace(/\/+$/, "");
  const [capsRes, quoteRes, nonceRes] = await Promise.all([
    fetchImpl(`${base}/v1/capabilities`, { headers: { accept: "application/json", "x-poa-fresh": "1" } }),
    fetchImpl(`${base}/v1/quote?name=${encodeURIComponent(name)}&action=setPrimaryName&signer=${encodeURIComponent(owner)}`, {
      headers: { accept: "application/json", "x-poa-fresh": "1" },
    }),
    fetchImpl(`${base}/v1/nonce?signer=${encodeURIComponent(owner)}`, {
      headers: { accept: "application/json", "x-poa-fresh": "1" },
    }),
  ]);
  if (!capsRes.ok) throw new Error(`CAPABILITIES_HTTP_${capsRes.status}`);
  if (!quoteRes.ok) throw new Error(`QUOTE_HTTP_${quoteRes.status}`);
  if (!nonceRes.ok) throw new Error(`NONCE_HTTP_${nonceRes.status}`);
  const [caps, quote, nonceData] = await Promise.all([capsRes.json(), quoteRes.json(), nonceRes.json()]);
  if (quote.owner !== owner) {
    throw new Error(`OWNER_MISMATCH: expected ${owner}, got ${quote.owner ?? "null"}`);
  }
  if (!quote.params?.expectedDeedId || !Number.isSafeInteger(quote.params?.expectedVersion)) {
    throw new Error("QUOTE_MISSING_DEED_PARAMS");
  }
  const nowSec = Math.floor(Number(quote.observedServerTime || Date.now() / 1000));
  const nextNonce = nonceData.nextNonce ?? nonceData.nonce;
  if (!Number.isSafeInteger(nextNonce) || nextNonce < 0) {
    throw new Error("INVALID_NEXT_NONCE");
  }
  const body = {
    domain: caps.domain ?? "poa-domains.local.intent.v1",
    revision: caps.revision,
    chainId: caps.chainId,
    genesisHash: caps.genesisHash,
    registryId: caps.registryId,
    policyHash: caps.policyHash,
    normalizationHash: caps.normalizationHash,
    signer: owner,
    coSigners: [],
    requestId: `coupon-primary-${nowSec}`,
    nonce: nextNonce,
    notBefore: 0,
    deadline: nowSec + ttlSeconds,
    maxTotal: "0",
    maxNetworkFee: "0",
    action: "setPrimaryName",
    params: {
      name: quote.params.name,
      expectedDeedId: quote.params.expectedDeedId,
      expectedVersion: quote.params.expectedVersion,
    },
  };
  return {
    unsignedPacket: { body, signatures: {} },
    submitUrl: `${base}/v1/intents`,
    verifyUrl: `${base}/v1/accounts/${encodeURIComponent(name)}`,
    instructions: [
      `1. Review unsignedPacket.body (action: setPrimaryName, name: ${name}, signer: ${owner}, nonce: ${nextNonce}).`,
      `2. Sign unsignedPacket.body locally with the ${owner} Ed25519 key (never share the private key).`,
      `3. POST { body, signatures } to ${base}/v1/intents (Content-Type: application/json).`,
      `4. Verify ${base}/v1/accounts/${encodeURIComponent(name)} returns primaryName: "${name}" and hasAvatar: true.`,
    ],
  };
}

if (import.meta.url === new URL(process.argv[1] || "", "file:///").href || (process.argv[1] && process.argv[1].endsWith("prepare-coupon-primary.mjs"))) {
  const origin = process.env.PUBLIC_EXPLORER_URL || DEFAULT_ORIGIN;
  const owner = process.argv[2] || DEFAULT_OWNER;
  const name = process.argv[3] || DEFAULT_NAME;
  const out = await preparePrimaryPacket({ origin, owner, name });
  console.log(JSON.stringify(out, null, 2));
}
