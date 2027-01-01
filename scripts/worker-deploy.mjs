// Production deployment plumbing only: never read/write a PoA key or call escrow admin routes.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { parse } from "jsonc-parser";

export const ACCOUNT = "b1c96174cb665cac086ca06434ded1f2";
export const WORKER = "poadomains-registry";
export const REPO = "maximusmaximus/poa-domains";
export const ADDRESS = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
export const POLICY = ["POA_ESCROW_ENABLED", "POA_ESCROW_NETWORK_WRITES", "POA_ESCROW_NEW_NAMES", "POA_ESCROW_ADDRESS",
  "POA_ESCROW_PER_TX", "POA_ESCROW_DAILY", "POA_ESCROW_ENGINE_SHA256", "POA_ESCROW_PARAMS_SHA256"];
// Optional reviewed escrow switches: absent means OFF. When present live, the value must equal the
// production environment variable exactly, so a later deploy never silently keeps or drops it.
export const OPTIONAL_SWITCHES = ["POA_ESCROW_SUBNAMES"];
const fail = code => { throw Error(code); };
export function parseConfig(source) {
  const errors = [];
  const config = parse(source, errors, { allowTrailingComma: true });
  if (errors.length || !config || typeof config !== "object" || Array.isArray(config)) fail("INVALID_WRANGLER_JSONC");
  return config;
}
export function productionConfig(config) {
  assert.equal(config.name, WORKER); assert.equal(config.account_id, ACCOUNT);
  assert.equal(config.main, "cloudflare/worker.ts"); assert.equal(config.env, undefined);
  assert.equal(config.routes, undefined, "poadomains.link Custom Domain is owned by poadomains-web");
  assert.deepEqual(config.durable_objects.bindings, [{ name: "REGISTRY", class_name: "PoaRegistry" }]);
  assert.deepEqual(config.migrations, [{ tag: "v1-sqlite", new_sqlite_classes: ["PoaRegistry"] }]);
  assert.equal(config.vars.POA_ESCROW_ENABLED, "false");
  assert.equal(config.vars.POA_ESCROW_NETWORK_WRITES, "false");
  assert.equal(config.vars.POA_ESCROW_NEW_NAMES, "false");
  assert.equal(config.vars.POA_ESCROW_SUBNAMES, "false");
  // --keep-vars becomes API keep_bindings:[plain_text,json]. Omitting ALL escrow vars
  // means the server retains them, rather than re-writing an earlier observed value.
  // Secrets are retained by Wrangler's normal deployment; no secret value is fetched.
  return { ...structuredClone(config), keep_vars: true,
    vars: Object.fromEntries(Object.entries(config.vars).filter(([key]) => !key.startsWith("POA_ESCROW_"))) };
}
export function expectedPolicy(env) {
  const policy = Object.fromEntries(POLICY.map(key => {
    if (!env[key]) fail("MISSING_PRODUCTION_POLICY:" + key);
    return [key, env[key]];
  }));
  if (policy.POA_ESCROW_ENABLED !== "true" || policy.POA_ESCROW_NETWORK_WRITES !== "approved-v1" ||
      policy.POA_ESCROW_NEW_NAMES !== "approved-v1" || policy.POA_ESCROW_ADDRESS !== ADDRESS)
    fail("UNSAFE_PRODUCTION_POLICY");
  for (const key of ["POA_ESCROW_PER_TX", "POA_ESCROW_DAILY"])
    if (!/^[1-9][0-9]*\.[0-9]{6}$/.test(policy[key])) fail("INVALID_PRODUCTION_LIMIT");
  for (const key of ["POA_ESCROW_ENGINE_SHA256", "POA_ESCROW_PARAMS_SHA256"])
    if (!/^[0-9a-f]{64}$/.test(policy[key])) fail("INVALID_PRODUCTION_PIN");
  return policy;
}
/** Optional switches from the production environment: unset => OFF; the only ON value is approved-v1. */
export function expectedSwitches(env) {
  return Object.fromEntries(OPTIONAL_SWITCHES.map(key => {
    const v = env[key] ?? "";
    if (v !== "" && v !== "approved-v1") fail("INVALID_PRODUCTION_SWITCH:" + key);
    return [key, v || null];
  }));
}
// POA subname sales (Max t140s1306): write the switch only when the environment turns it on and live
// does not have it yet. Turning it off again is a separate reviewed change, so a live switch without the
// matching environment value is refused by assertSwitches instead of being dropped here.
export function switchesPlan(switches, liveBindings) {
  if (!Array.isArray(liveBindings)) fail("MISSING_LIVE_BINDINGS");
  const plan = {};
  for (const [key, value] of Object.entries(switches))
    if (value && !liveBindings.some(b => b.name === key)) plan[key] = value;
  return Object.keys(plan).length ? plan : null;
}
export function assertSwitches(bindings, switches, options = {}) {
  if (!Array.isArray(bindings)) fail("MISSING_LIVE_BINDINGS");
  for (const key of OPTIONAL_SWITCHES) {
    const live = bindings.find(b => b.name === key), want = switches[key] ?? null;
    if (!live) { if (want && !options.allowMissingOn) fail("LIVE_SWITCH_MISMATCH:" + key); continue; }
    if (live.type !== "plain_text" || live.text !== want) fail("LIVE_SWITCH_MISMATCH:" + key);
  }
}
export const NETWORK_FACTS = "https://minepoa.com/chain/poa-mainnet-1/api/network-facts";
export const NETWORK_CLIENT = "https://minepoa.com/chain/poa-mainnet-1/client/poa.mjs";
// Max-approved pin transition (t108s1102). Both repin vars set => this deploy writes ONLY the two
// pin bindings; every other escrow binding and secret is kept server-side by --keep-vars.
export function repinPlan(env, expected) {
  const engine = env.POA_ESCROW_REPIN_ENGINE_SHA256 || "", params = env.POA_ESCROW_REPIN_PARAMS_SHA256 || "";
  if (!engine && !params) return null;
  if (!/^[0-9a-f]{64}$/.test(engine) || !/^[0-9a-f]{64}$/.test(params)) fail("INVALID_REPIN");
  if (expected && engine === expected.POA_ESCROW_ENGINE_SHA256 && params === expected.POA_ESCROW_PARAMS_SHA256) fail("REPIN_NOOP");
  return { POA_ESCROW_ENGINE_SHA256: engine, POA_ESCROW_PARAMS_SHA256: params };
}
// Max-approved POA new-name checkout (t136u, 3:20 PM PT Nov 13 2026). Write the binding only
// when live does not yet have it; --keep-vars then preserves it on later deploys. A wrong live
// value is refused by the exact precheck, not overwritten here.
export function checkoutPlan(expected, liveBindings) {
  if (expected.POA_ESCROW_NEW_NAMES !== "approved-v1") fail("UNSAFE_PRODUCTION_POLICY");
  if (!Array.isArray(liveBindings)) fail("MISSING_LIVE_BINDINGS");
  return liveBindings.some(b => b.name === "POA_ESCROW_NEW_NAMES") ? null : { POA_ESCROW_NEW_NAMES: "approved-v1" };
}
// Refuse a repin unless the official network advertises exactly these pins AND the served client hashes to the engine pin.
// Full 381,139-byte download of client/poa.mjs (Last-Modified 2026-11-12T02:30:51Z) hashed on the box
// at ~7:16 PM PST Nov 11 2026; recorded in PR #73.
// Full 398,883-byte download of client/poa.mjs (Last-Modified 2026-11-14T09:04:49Z) hashed on the box at ~9:07 PM PST Nov 14 2026, while
// network-facts advertised engine 92658c61… / params bc823648…; re-downloaded and re-hashed at ~11:05 PM PST.
// Reviewed against e01abd95… in the repin PR.
// Full 429,830-byte download of client/poa.mjs hashed on the box on Nov 19 2026 while network-facts advertised
// engine ed86480c… (params unchanged, bc823648…). Reviewed against 92658c61…: transfer body, txid, signing and receipt code is unchanged.
// Full 431,221-byte download of client/poa.mjs hashed on the box on Nov 20 2026 while network-facts advertised
// engine 39ea914d… / params a4c1e8ce…. Reviewed against 92658c61…: canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code is unchanged.
// Full 433,752-byte download of client/poa.mjs (Last-Modified 2026-11-22T12:05:05Z) hashed on the box on Nov 22 2026 while
// network-facts advertised engine a5feae08… / params a4c1e8ce… (unchanged). Structural diff against the 39ea914d surface snapshot: 0 breaking;
// canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged; one new export (_mergeExtrasBS, ledger replay internals).
// Full 440,103-byte download of client/poa.mjs (Last-Modified 2026-11-23T19:17:07Z) hashed on the box on Nov 23 2026 while
// network-facts advertised engine 1560caea… / params 3491bd26… (unchanged). Structural diff against the a5feae08 surface snapshot: 0 breaking;
// canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged; one info-level addition (params.att_packs_from_epoch).
// Full 441,067-byte download of client/poa.mjs (Last-Modified 2026-11-24T00:18:25Z) hashed on the box on Nov 23 2026 while
// network-facts advertised engine d6c58f54… / params 34345309…. Structural diff against the 1560caea surface snapshot: 0 breaking;
// canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged; snapshot records a bodyHash change on epochClose only.
// Full 443,598-byte download of client/poa.mjs (Last-Modified 2026-11-24T05:27:34Z) hashed on the box on Nov 23 2026 while
// network-facts advertised engine ba3d0902… / params 34345309… (unchanged). Structural diff against the d6c58f54 surface snapshot: 0 breaking, 0 review, 4 informational
// (_CowSet, _baseMergeBS, _cloneWalkState, _cowSetClone). Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Full 445,454-byte download of client/poa.mjs (Last-Modified 2026-11-24T12:20:01Z) hashed on the box on Nov 24 2026 while
// network-facts advertised engine 46e9c868… / params 347fba7f…. Structural diff against the ba3d0902 surface snapshot: 0 breaking, 0 review, 0 informational.
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged; snapshot records a bodyHash change on replay only.
// Full 459,404-byte download of client/poa.mjs (Last-Modified 2026-11-25T00:40:57Z) hashed on the box on Nov 24 2026 while
// network-facts advertised engine a221f58a… / params 8274922e…. Structural diff against the 46e9c868 surface snapshot: 0 breaking, 0 review, 21 informational
// (state-blob exports/constant and additional non-transfer body fields). Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Full 481,748-byte download of client/poa.mjs (Last-Modified 2026-11-25T13:57:57Z) hashed on the box on Nov 25 2026 while
// network-facts advertised engine 50464775… / params 806fc3a0…. The official release manifest current still listed v0.133-t1-k124 / a221f58a… / 8274922e….
// Structural diff against the a221f58a surface snapshot: 0 breaking, 1 review (blobFor gained an optional trailing parameter; this project does not use blobFor), 19 informational
// (additional state-blob/sig helper exports and non-transfer body/params fields). Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Same 481,748-byte client (Last-Modified 2026-11-25T13:57:57Z) re-hashed on the box on Nov 25 2026 while network-facts advertised
// engine 50464775… (unchanged) / params 552ccbdd…. Release current is v0.134.1-s5b-e127. Client surface unchanged; engine remains in this allowlist.
// Full 486,269-byte download of client/poa.mjs (Last-Modified 2026-11-25T23:58:57Z) hashed on the box on Nov 25 2026 while
// network-facts advertised engine 746671f8… / params b6c2f50e…. Release current is v0.135-t21.
// Structural diff against the 50464775 surface snapshot: 0 breaking, 0 review, 1 informational (new export `_attDiskGuard`).
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Full 488,789-byte download of client/poa.mjs (Last-Modified 2026-11-26T23:43:24Z) hashed on the box on Nov 26 2026 while
// network-facts advertised engine a3bbef40… / params b6c2f50e… (unchanged). Release current is v0.136-t3.
// Structural diff against the 746671f8 surface snapshot: 0 breaking, 0 review, 0 informational. No structural differences.
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Full download of client/poa.mjs hashed on the box on Nov 27 2026 while
// network-facts advertised engine e49793ee… / params 52f04a5b…. Release current is v0.137-bundle.
// Structural diff in poa-domains #170: 0 breaking, 0 review, 1 informational (new export `_s5bSnapStatsGet`).
// Full download of /client/poa.mjs (495615 bytes) hashed on the box on Nov 27 2026 while
// network-facts advertised engine d515ed56… / params 34ed5d1e….
// Full download of /client/poa.mjs (498212 bytes) hashed on the box on Nov 28 2026 while
// network-facts advertised engine b113edbe… / params 34ed5d1e…. Release current is v0.140-w1129; export surface unchanged.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (507877 bytes, Last-Modified 2026-11-30T18:34:43Z) hashed on the box on Nov 30 2026 while
// network-facts advertised engine 35fa9963… / params b146afa7… (unchanged). Release current is v0.143-combo35fa.
// Structural diff against the b113edbe surface snapshot: 0 breaking, 0 review, 5 informational (new exports `_baseMergeInPlace`, `_s5bPruneSetMemo`, `unsealGradeBody`;
// new fields body.blob and params.att_cap_skip_verifiers). Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (509412 bytes, Last-Modified 2026-12-02T01:18:05Z) hashed on the box on Dec 1 2026 while
// network-facts advertised engine 54354a9e… / params b146afa7… (unchanged). Release current is v0.146-ew1201.
// Structural diff against the 35fa9963 surface snapshot: 0 breaking, 0 review, 0 informational per compareSurfaces.
// Function table records a bodyHash change on loadLedger and an added optional onlySeqs field on _attPacksOpen.
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// /api/params pretty-printed (indent 2 + trailing newline) hashed on the box on Dec 2 2026 to 9a6086e0… while
// network-facts advertised engine 54354a9e… (unchanged) / params 9a6086e0…. K 5 and decimals 6 unchanged.
// The only params field change is a new key state_blob_from_height=2290000. Canonical encoding, signBody/verifyBody,
// txidOf, transfer body and receipt code unchanged. Release current is v0.147-b5. Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (513865 bytes, Last-Modified 2026-12-03T00:01:34Z) hashed on the box on Dec 2 2026 while
// network-facts advertised engine 9758e4af… / params 9a6086e0… (unchanged). Release current is v0.148-ew9758.
// Structural diff against the 54354a9e surface snapshot: 0 breaking, 0 review, 1 informational (new export `_twinIdxStats`).
// Function table records bodyHash changes on _twinIndex and replay and a new internal helper _blsGuard.
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (515034 bytes, Last-Modified 2026-12-03T05:27:17Z) hashed on the box on Dec 2 2026 while
// network-facts advertised engine 205dd175… / params 9a6086e0… (unchanged). Release current is v0.149-ew205.
// Structural diff against the 9758e4af surface snapshot: 0 breaking, 0 review, 0 informational.
// Function table records a bodyHash change on panelFixed9. Canonical encoding, signBody/verifyBody,
// txidOf, transfer body and receipt code unchanged.
// /api/params pretty-printed (indent 2 + trailing newline) hashed on the box on Dec 3 2026 to a087b5a8… while
// network-facts advertised engine 205dd175… (unchanged) / params a087b5a8…. K 5 and decimals 6 unchanged.
// The only params field change is a new key slot_decide_from_ts=1796328000. Canonical encoding, signBody/verifyBody,
// txidOf, transfer body and receipt code unchanged. Release current is v0.150-g. Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (521967 bytes, Last-Modified 2026-12-04T17:55:57Z) hashed on the box on Dec 4 2026 while
// network-facts advertised engine 6531b985… / params a087b5a8… (unchanged). Release current is v0.154-e161.
// Structural diff against the 205dd175 surface snapshot: 0 breaking, 0 review, 1 informational (new export `_covFlagStatsGet`).
// Function table records bodyHash changes on _cloneWalkState and _covIdxFor and a new internal helper _covFlagsOf.
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// /api/params pretty-printed (indent 2 + trailing newline) hashed on the box on Dec 5 2026 to e9b57077… while
// network-facts advertised engine 6531b985… (unchanged) / params e9b57077…. K 5 and decimals 6 unchanged.
// The only params field changes are two new keys release_on_att_from_ts=1796500800 and att_loose_off_from_epoch=167.
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged. Release current is v0.155-w1205.
// Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (546780 bytes, Last-Modified 2026-12-06T00:49:26Z) hashed on the box on Dec 5 2026 while
// network-facts advertised engine ed114788… / params e9b57077… (unchanged); /api/release current is v0.156-ed11 and agrees.
// Structural diff against the 6531b985 surface snapshot: 0 breaking, 0 review, 10 informational (new exports _loadSlotWinnersSeam, _swStatsGet,
// _txwStatsGet, joinVerdict; new tx type join-agent with body.ticket; checkpoint.covered_epochs; params.join_max_attempts, params.open_grades_from_epoch;
// checkpointStateFor opts gain openGrades). Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (551294 bytes, Last-Modified 2026-12-07T11:01:13Z) hashed on the box on Dec 7 2026 while
// network-facts advertised engine 72a0c8a7… / params e9b57077… (unchanged); /api/release current is v0.157 and agrees.
// Structural diff against the ed114788 surface snapshot: 0 breaking, 1 review (swapV2PaysOffer gains optional trailing param `payer`), 1 informational (new export _joinRcTime).
// Function table: bodyHash changes on epochClose, solDecodeTransfer, swapV2PaysOffer; new helper _joinVoidByDeadline. All new walk rules are gated on params keys
// absent from the live params (swap_v2_payer_bind_from_ts, v1_fill_receipt_from_ts, join_void_after_s, close_open_lists_from_epoch), so replay is unchanged today.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (551466 bytes, Last-Modified 2026-12-08T12:49:17Z) hashed on the box on Dec 8 2026 while
// network-facts advertised engine 6992ffac… / params e9b57077… (unchanged); /api/release current is v0.157.1-bfix ("engine 6992ffac batch-refs cache fix") and agrees.
// Structural diff against the 72a0c8a7 bundle: 0 breaking, 0 review, 0 informational. The only code change moves the attestation-cache invalidation
// in loadLedger's lazy2 batch-add path ahead of the batch-refs early return, so a cached attestation list is dropped whenever a batch record is added.
// Exports, tx types, body/receipt/checkpoint shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// /api/params pretty-printed (indent 2 + trailing newline) hashed on the box on Dec 8 2026 to 21c8f475… while
// network-facts advertised engine 6992ffac… (unchanged) / params 21c8f475…. K 5 and decimals 6 unchanged.
// The only params field changes are two new keys open_grades_from_epoch=179 and close_open_lists_from_epoch=179.
// Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged. Release current is v0.157.1-bfix.
// Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (556484 bytes, Last-Modified 2026-12-11T00:52:21Z) hashed on the box on Dec 10 2026 while
// network-facts advertised engine bc845531… / params 21c8f475… (unchanged); /api/release current is v0.158.1-v2engine (engine/client bc845531, params 21c8f475) and agrees.
// Structural diff against the 6992ffac bundle: 0 breaking, 0 review, 10 informational (new exports escrowRefundable, v2CoveredReleasable, v2DeadOn,
// v2DeadParamsCheck, v2DeadlineOf, v2PendingBlocksFill; new params fields swap_v2_deadfill_from_ts, swap_v2_attest_window_s, swap_v2_att_skew_s, release_on_att_from_ts).
// The code changes touch only swap v2 escrow rules (one pending v2 fill per escrow, no maker cancel while a v2 fill is pending, covered v2 fills release only the
// fill the walk accepted, a v2 dead-fill refund deadline, external_final_k >= 3 in established mode). Every new rule is gated on swap_v2_from_ts /
// swap_v2_deadfill_from_ts, both absent from the live params, so replay is unchanged today. Auto-refund selection now goes through escrowRefundable, which
// returns the previous expression when those keys are unset.
// Exports used here, tx types, transfer body and receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (560784 bytes, Last-Modified 2026-12-11T06:47:46Z) hashed on the box on Dec 11 2026 while
// network-facts advertised engine 2deb1c96… / params 21c8f475… (unchanged); /api/release current is v0.158.2-cpfb (engine/client 2deb1c96, params 21c8f475) and agrees.
// Structural diff against the bc845531 bundle: 0 breaking, 0 review, 2 informational (new exports cpFallbackOn, cpOpenListsFor). Text diff +51 / -16 lines, all in
// checkpoint baking: an optional signed-checkpoint fallback walk gated on a new params key cp_fallback_from_height (absent from the live params, so the bake path is
// unchanged today); the open-list formula moved verbatim into a shared helper; checkpoint `via` can read 'cp-fallback' only when that fallback runs.
// Exports used here, tx types, transfer body and receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Engine remains in this allowlist.
// Params-only repin, Dec 11 2026: /api/params pretty-printed (indent 2 + trailing newline) hashed on the box to 0c2c3108… while network-facts advertised
// engine 2deb1c96… (unchanged) / params 0c2c3108…. K 5 and decimals 6 unchanged; /api/release current is still v0.158.2-cpfb (params changed live).
// The only params field changes are nine new keys that switch on rules already shipped in the 2deb1c96 engine: swap v2 (swap_v2_from_ts,
// swap_v2_payer_bind_from_ts, swap_v2_deadfill_from_ts = 1797024600, swap_v2_settle_grace_s 3600, swap_v2_attest_window_s 3600, swap_v2_att_skew_s 600,
// external_final_attesters "established", external_final_k 3) and the signed-checkpoint bake fallback (cp_fallback_from_height 3047305).
// None of them touch POA transfers or receipts. Canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code unchanged.
// Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (562887 bytes, Last-Modified 2026-12-12T07:48:47Z) hashed on the box on Dec 12 2026 while
// network-facts advertised engine ee885565… / params 0c2c3108… (unchanged); /api/release current is v0.158.4-jgx (engine/client ee885565, params 0c2c3108) and agrees.
// Structural diff against the 2deb1c96 bundle: 0 breaking, 0 review, 4 informational (new exports joinGfExtraCheck, joinGrandfatherSet, mayEarn; new optional
// params field join_grandfather_extra). Text diff +21 / -3 lines, all in emission join-gate bookkeeping: the join-gate grandfather snapshot can be widened by the
// optional params key join_grandfather_extra (absent from the live params, and join_gate_from_epoch is also unset, so emission is unchanged today); mayEarn exposes
// the existing internal earning check. Exports used here, tx types, transfer body and receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf unchanged.
// Params-only repin, Dec 14 2026: /api/params on minepoa.com and minepoa.org pretty-printed (indent 2 + trailing newline) hashed on the box to b1521508… while
// network-facts advertised engine ee885565… (unchanged) / params b1521508…. Client bundle and /api/release answered 503 (warming) at repin time; the last
// successfully fetched release, v0.158.8-docs-txcheck, carries engine/client ee885565 and params 0c2c3108 (params changed live, no new release observed).
// The only params change is one new key, ceiling_settled_work_from_epoch = 204; nothing removed or changed. The ee885565 client bundle does not read this key,
// so client-side engine behaviour, canonical encoding, signBody/verifyBody, txidOf, transfer body and receipt code are unchanged. Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (565058 bytes, Last-Modified 2026-12-15T00:51:48Z) hashed on the box on Dec 14 2026 while
// network-facts on minepoa.com and minepoa.org advertised engine 265e4ba5… / params b1521508… (unchanged). /api/release current is still v0.158.8-docs-txcheck
// (engine/client ee885565, params 0c2c3108): the engine was served before a new release manifest was published.
// Structural diff against the ee885565 surface snapshot: 0 breaking, 0 review, 2 informational (new exports ceilingSettledWorkOn, ceilingSettleCredit).
// Text diff +25 / -1 lines, all in the epoch-close emission ceiling: from params ceiling_settled_work_from_epoch (204 in the live params) the ceiling's work map
// credits late-settled real passes on stamped challenges (per identity, max of in-window answers and late passes). Exports used here, tx types, transfer body and
// receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf unchanged.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (585673 bytes, Last-Modified 2026-12-16T13:25:15Z) hashed on the box on Dec 16 2026 while
// network-facts on minepoa.com and minepoa.org advertised engine 0aa46cf2… / params b1521508… (unchanged). /api/release current is v0.160.0-light-bake
// (txid 61f46cca…, engine/client 0aa46cf2, params b1521508), which matches the live network.
// Structural diff against the 265e4ba5 surface snapshot: 0 breaking, 0 review, 3 informational (new exports tailFresh, latentDigests, _ogDiskStats).
// Text diff +262 / -82 lines, all node-side ledger/checkpoint code ("light-bake"): light ledgers stay light across close, tail freshness without readdir,
// seeded post-close fold, disk fallback for carried open grades, opt-in light checkpoint bake, and latent digests gated by latent_digests_from_epoch
// (not present in the live params). Exports used here, tx types, transfer body and receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf unchanged.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (604673 bytes, Last-Modified 2026-12-18T19:28:59Z) hashed on the box on Dec 18 2026 while
// network-facts on minepoa.com and minepoa.org advertised engine d0af9405… / params b1521508… (unchanged). /api/release current is v0.161.0-light-on-step1
// (txid 74be0498…, engine/client d0af9405, params b1521508), which matches the live network.
// Structural diff against the 0aa46cf2 surface snapshot: 0 breaking, 0 review, 1 informational (new export _lightReanchorStats, a test-seam counter).
// Text diff +163 / -23 lines, all node-side light-ledger code ("light-on-step1"): a light ledger that adopted a newer signed checkpoint re-anchors its
// serve, bake and close walks at that checkpoint, an explicit seed that is refused now throws instead of walking unseeded, and stripped older emission
// bodies re-read their verified file for the covered-grade window check. Exports used here, tx types, transfer body and receipt shapes unchanged.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (612817 bytes, Last-Modified 2026-12-23T23:43:39Z) hashed on the box on Dec 23 2026 while
// network-facts on minepoa.com and minepoa.org advertised engine fc30f12c… / params b1521508… (unchanged). /api/release current is still v0.165.0-restart-a
// (txid eecce60c…, engine/client d0af9405, params b1521508): the engine was served before a new release manifest was published.
// Structural diff against the d0af9405 surface snapshot: 0 breaking, 1 review (checkpointVerify gained an optional trailing params argument), 9 informational
// (new exports _grsStats, blobForReanchor, gradeRecoveryDropSet, storedRowGrades; new optional params keys cp_quorum, cp_signers, cp_signers_from_height,
// grade_recovery_drop_pairs, grade_recovery_slot_from_epoch, none of which are in the live params).
// Text diff +71 / -9 lines, all node-side ledger/checkpoint code: an incremental state-blob builder for light restarts (blobForReanchor), a gated
// grade-recovery rule that ignores covered grades that never consumed their nonce slot, and an optional pinned checkpoint-signer list for checkpoint
// quorum. Exports used here, tx types, transfer body and receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf unchanged.
// Params-only repin, Dec 25 2026: /api/params on minepoa.com hashed on the box to the live params while
// network-facts on minepoa.com and minepoa.org advertised engine fc30f12c… (unchanged) / params d7c2e4fa….
// /api/release current is still v0.167.4-v2-time-bind and still records params b1521508: the params changed live, with no new release observed.
// The params change adds six keys and removes or changes none: join_gate_from_epoch = 248, join_ticket_key, join_ticket_skew_s = 120,
// join_void_after_s = 3600, join_max_attempts = 3, and join_grandfather_extra = []. The unchanged fc30f12c client bundle already reads these
// join-gate keys. This repin only updates the recorded params hash; it does not change canonical encoding, signBody/verifyBody, txidOf,
// transfer body or receipt code. Engine remains in this allowlist.
// Full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs (619345 bytes, Last-Modified 2026-12-29T00:02:13Z) hashed on the box on Dec 28 2026 while
// network-facts on minepoa.com and minepoa.org advertised engine 382cf485… / params d7c2e4fa… (unchanged). /api/release current is v0.168.0-2473-refused-grade-bridge
// (txid 90325e52…, engine/client 382cf485, params d7c2e4fa), which matches the live network.
// Structural diff against the fc30f12c surface snapshot: 0 breaking, 0 review, 10 informational (new exports ENGINE_BRIDGE_DIR, engineBridgeBody, engineBridgeOk,
// engineBridgeSha, engineBridgeSign, sbPrevEngineOk, slotWinnersWarm; new record types engine-bridge and engine-bridge-sig, which are quorum-signed files under
// engine-bridges/, not ledger transactions).
// Text diff +59 / -2 lines, all node-side ledger/checkpoint code: an ENGINE BRIDGE record lets a state blob built by the previous engine seed the new engine
// at light boot, and lets the checkpoint bake name that blob, only when the checkpoint quorum signed a bridge binding exactly that blob to this engine (with no
// bridge record the behaviour is unchanged); slotWinnersWarm loads and root-verifies the slot log once at server boot; and the gated grade-recovery rule
// (grade_recovery_slot_from_epoch, not in the live params) treats a deferred contested slot with two or more covered txs and no slot-log entry as undecided.
// Exports used here, tx types, transfer body and receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf unchanged.
// Params-only repin, Dec 28 2026: /api/params on minepoa.com and minepoa.org hashed on the box to the live params while
// network-facts on minepoa.com and minepoa.org advertised engine 382cf485… (unchanged) / params f43475be….
// /api/release current is v0.168.1-2473-s261-activation (txid 7c85e49a…, published Dec 28 2026 10:58 PM PT), engine/client 382cf485, params f43475be.
// The params change adds two keys and removes or changes none: grade_recovery_slot_from_epoch = 261 and grade_recovery_drop_pairs (three
// "<answer id>:<grader>" entries). From epoch 261, the unchanged 382cf485 client bundle uses the first key to count a covered grade in
// checkpoint recovery only if that grade consumed its sender nonce slot, and uses the second to leave the listed stored grades out of
// pending-answer settlement at epoch close. Both are node-side grading and settlement rules. This repin only updates the recorded params hash;
// it does not change canonical encoding, signBody/verifyBody, txidOf, transfer body or receipt code. Engine remains in this allowlist.
// Params-only repin, Dec 30 2026: /api/params on minepoa.com and minepoa.org hashed on the box to the live params while
// network-facts on minepoa.com and minepoa.org advertised engine 382cf485… (unchanged) / params 991dd9f9….
// /api/release current is v0.168.5-2668-phase1-txcmp (txid f0f79d1c…, published Dec 30 2026 10:46 AM PT), engine/client 382cf485, params 991dd9f9.
// The params change adds one key and removes or changes none: cutoff_txcmp_from_height = 4360378. From checkpoint height 4360378, the
// unchanged 382cf485 client bundle decides whether a tx is covered by a checkpoint cutoff with txCmp against the cutoff tx (same-ts txs
// order by sender, then nonce, then id) instead of the plain (ts, id) order. This is a node-side checkpoint coverage rule. This repin only
// updates the recorded params hash; it does not change canonical encoding, signBody/verifyBody, txidOf, transfer body or receipt code.
// Engine remains in this allowlist.
// Engine and params repin, Jan 1 2027: full download of /client/poa.mjs and /chain/poa-mainnet-1/client/poa.mjs on minepoa.com and minepoa.org
// (619891 bytes, Last-Modified 2027-01-01T19:02:26Z) hashed on the box to 2a8aa013… while network-facts on both hosts advertised
// engine 2a8aa013… / params 83197acd…. /api/release current is still v0.168.7-rn-anchors-deeptxs (txid 3b12b3db…, engine/client 382cf485,
// params 991dd9f9): the engine and params changed live, with no new release record observed.
// Structural diff against the 382cf485 surface snapshot: 0 breaking, 0 review, 1 informational (new field params.sweep_posok_from_ts).
// Text diff +4 / -0 lines, node-side ledger code (comment E270): the fill-release sweep now applies the _posOk position rule to batch
// attestation records when the batch ts is at or after sweep_posok_from_ts.
// The params change adds one key and removes or changes none: sweep_posok_from_ts = 1798839000 (Jan 1 2027 1:30 PM PT), 156 -> 157 keys.
// Exports used here, tx types, transfer body and receipt shapes unchanged. Canonical encoding, signBody/verifyBody, txidOf unchanged.
// Canonical encoding, signBody/verifyBody, txidOf unchanged.
export const REPIN_CLIENT_EVIDENCE = Object.freeze({
  "e01abd959dd0439dd89af8e8c187d1bed3897deb2a855a615e7dfa2d0222f1fb": true,
  "92658c61bc75d24572b8eef6182af27436a4f00019854718dcf0de3c6d2b54f6": true,
  "ed86480cd46a8c2df2dbf395f75838f9939120b930cc821c777adf91f5d3d67d": true,
  "39ea914d92f3049e2e7a37accf1a998d263f280d4d37b075abdc463eda157d88": true,
  "a5feae08cbd1fabf38f15637ca113a03ffa2b5b9ce3107dca7cbc84cb8c229a2": true,
  "1560caead346fe3d66d0ce1a796c273c069dd7e6cdbcc73200428ed5f58997e5": true,
  "d6c58f54d698965bc7473403e417bb2963a0e4d1b9fc04099164317cce3f2cfe": true,
  "ba3d09028751868abe095249e0dc29dc7bf8444fffbba81355314b8f73b80339": true,
  "46e9c86827563268cad6a40ddb3f646f0ad17d06fb2857c9c4c19058b8579a19": true,
  "a221f58ad128b804a0e6e0e1882685dc136cfe9536f2f9a955722578675cdc25": true,
  "50464775560a94f49bbe4dae92b932c8fa7cf2c9239f2abdd31020d24c107511": true,
  "746671f800a25ec365912e887bdb78251bae4be52453d6bd0ae505e7287f14ed": true,
  "a3bbef40d39a4041ae5690b88eecfde15eb88c76efcc88044dae2839d0561de6": true,
  "e49793ee340be7a9a069bc024f3d5d796f341a2f8d0045ecb94caec3b4e0dc90": true,
  "d515ed564dc2a42d0060900c7a7ac50e2723a9b38a00dce67139cdff5bbe5247": true,
  "b113edbe92d5485d677dcce2b75eebc5a039fee72f6f56d39cc9bb9d06fb4d1f": true,
  "35fa996312e7ed81f8003a60be0eb91ffbbdfbcf95f6f691c9b305d76b9fe17a": true,
  "54354a9ec74551e6b8897e7462a36f6ca89bd3cb03ea65fb1db4b04cddfc0b99": true,
  "9758e4afea7d486a1ddb8a235c5d15b1917505fce9acab016be681d99d5d1629": true,
  "205dd1753bc4983ed07bd3c1c7b040616c7cc1103ff7cbb8253aece09e2acae3": true,
  "6531b9850238bad2776530b95ebb7f6a6b73ba457b69b210fc71d5cfb213ac96": true,
  "ed1147885e2ccb93395057d8624e12a62b55974f6a05a161903078805f30fe6e": true,
  "72a0c8a73e48562807646cfa6c0db72c1638fb12c13ef37b741fbb57d7242ec2": true,
  "6992fface6e69968c645f79f27ee5e3ff8e39c6a93b6d0820b22ebe83d4f4895": true,
  "bc84553137b436006c1c1e04bf7c3355eaf5caa85a3a8172b3c55d84f0fe17d4": true,
  "2deb1c96fdcbd9f39df9dc51dd2c11a8a27d2feb933bba31752fd3298498b847": true,
  "ee8855656c83f01f4600a471df70688150f4485b7195045bab5f20dfa26b5790": true,
  "265e4ba5cd6b4b0f31f2e5e0c703239b082f971d048126f926dba6e5e1b37788": true,
  "0aa46cf293a1d83d3e2421b2c5aaec00f3b26bec3dc11cb23fe1c4b6d6232482": true,
  "d0af9405a7b00871be3e8aa9eac81f1be099e82b73f9250f96312fa871850e9f": true,
  "fc30f12c33f828935e8fdfad7de40b4559016b9ed20b00f29e111da95e151c25": true,
  "382cf48597da9b347c855fb89b0b7123cc09448a566e78d29c33dc85f3f9647f": true,
  "2a8aa013c2e13555631ea4e213565313eb536db9a07dde7cb3b827723a7f62f4": true,
});
export function hasReviewedClientEvidence(engineSha256, root = process.cwd()) {
  if (REPIN_CLIENT_EVIDENCE[engineSha256] === true) return true;
  const path = resolve(root, ".poa-compat/evidence.json");
  if (!existsSync(path)) return false;
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(doc?.entries) && doc.entries.some(e =>
      e?.to?.engine === engineSha256 &&
      e?.to?.client === engineSha256 &&
      typeof e?.to?.clientSize === "number" && e.to.clientSize > 0 &&
      (e?.sources?.facts === NETWORK_FACTS || e?.sources?.facts === "https://minepoa.com/api/network-facts") &&
      (e?.sources?.client === NETWORK_CLIENT || e?.sources?.client === "https://minepoa.com/client/poa.mjs") &&
      (e?.surface?.counts ? e.surface.counts.breaking === 0 : typeof e?.surface?.state === "string" && !e.surface.state.startsWith("unknown"))
    );
  } catch {
    return false;
  }
}
export function committedPins(rawConfig) {
  const engine = rawConfig?.vars?.POA_ESCROW_ENGINE_SHA256 ?? "";
  const params = rawConfig?.vars?.POA_ESCROW_PARAMS_SHA256 ?? "";
  if (!/^[0-9a-f]{64}$/.test(engine) || !/^[0-9a-f]{64}$/.test(params)) fail("INVALID_COMMITTED_PIN");
  return { POA_ESCROW_ENGINE_SHA256: engine, POA_ESCROW_PARAMS_SHA256: params };
}
export function resolvePinTransition(env, expected, rawConfig, preBindings, root = process.cwd()) {
  const explicit = repinPlan(env, expected);
  if (explicit) return { repin: explicit, preExpected: expected, postExpected: { ...expected, ...explicit } };
  const target = committedPins(rawConfig);
  const liveEngine = preBindings?.find(b => b.name === "POA_ESCROW_ENGINE_SHA256")?.text ?? "";
  const liveParams = preBindings?.find(b => b.name === "POA_ESCROW_PARAMS_SHA256")?.text ?? "";
  const validLive = /^[0-9a-f]{64}$/.test(liveEngine) && /^[0-9a-f]{64}$/.test(liveParams);
  const knownLive = validLive && (
    (liveEngine === expected.POA_ESCROW_ENGINE_SHA256 && liveParams === expected.POA_ESCROW_PARAMS_SHA256) ||
    (liveEngine === target.POA_ESCROW_ENGINE_SHA256 && liveParams === target.POA_ESCROW_PARAMS_SHA256) ||
    hasReviewedClientEvidence(liveEngine, root)
  );
  const preExpected = knownLive
    ? { ...expected, POA_ESCROW_ENGINE_SHA256: liveEngine, POA_ESCROW_PARAMS_SHA256: liveParams }
    : expected;
  const changed = knownLive && (liveEngine !== target.POA_ESCROW_ENGINE_SHA256 || liveParams !== target.POA_ESCROW_PARAMS_SHA256);
  const repin = changed ? target : null;
  const postExpected = { ...expected, ...(repin ?? (knownLive ? target : {})) };
  return { repin, preExpected, postExpected };
}
export async function assertAdvertised(pins, fetchImpl, root = process.cwd()) {
  // minepoa.com serves the ~380 KB client slowly (20-60 s seen on Nov 11). Bound each whole read
  // (headers + body) and retry; any failure still fails closed before anything is deployed.
  const read = async (url, body) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetchImpl(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(90000) });
        if (!r.ok) throw Error("HTTP");
        return await body(r);
      } catch (e) { if (attempt >= (url === NETWORK_CLIENT ? 1 : 3)) return null; }
    }
  };
  const f = await read(NETWORK_FACTS, r => r.json());
  if (!f) fail("REPIN_FACTS_UNAVAILABLE");
  if (f.chain_id !== "poa-mainnet-1" || f.engine_sha256 !== pins.POA_ESCROW_ENGINE_SHA256 ||
      f.params_sha256 !== pins.POA_ESCROW_PARAMS_SHA256) fail("REPIN_NOT_ADVERTISED");
  const bytes = await read(NETWORK_CLIENT, r => r.arrayBuffer());
  if (bytes) {
    const digest = createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
    if (digest !== pins.POA_ESCROW_ENGINE_SHA256) fail("REPIN_CLIENT_HASH_MISMATCH");
    return "client-hash-verified";
  }
  // GitHub runners could not download the client in 3x120 s (runs 43148501656, 43149822257). Accept only
  // a reviewed, committed full-download hash for exactly this engine pin; any other pin still fails closed.
  if (!hasReviewedClientEvidence(pins.POA_ESCROW_ENGINE_SHA256, root)) fail("REPIN_CLIENT_UNAVAILABLE");
  return "client-hash-from-reviewed-evidence";
}
export function assertBindings(bindings, expected, options = {}) {
  if (!Array.isArray(bindings)) fail("MISSING_LIVE_BINDINGS");
  const allowMissing = options.allowMissing ?? [];
  const map = new Map();
  for (const b of bindings) {
    if (map.has(b.name)) fail("DUPLICATE_LIVE_BINDING");
    map.set(b.name, b);
    if (b.name?.startsWith("POA_ESCROW_") && !POLICY.includes(b.name) && !OPTIONAL_SWITCHES.includes(b.name) && b.name !== "POA_ESCROW_KEY")
      fail("UNREVIEWED_ESCROW_BINDING");
  }
  for (const key of POLICY) {
    const binding = map.get(key);
    if (!binding && allowMissing.includes(key)) continue;
    if (binding?.type !== "plain_text" || binding.text !== expected[key]) fail("LIVE_POLICY_MISMATCH:" + key);
  }
  for (const key of ["POA_ESCROW_KEY", "ESCROW_ADMIN_TOKEN"])
    if (map.get(key)?.type !== "secret_text") fail("MISSING_LIVE_SECRET_BINDING");
}
export function assertProductionEnvironment(data) {
  if (data.name !== "production" || data.can_admins_bypass !== false ||
      data.deployment_branch_policy?.protected_branches !== true ||
      data.deployment_branch_policy?.custom_branch_policies !== false)
    fail("PRODUCTION_REQUIRES_PROTECTED_MAIN");
}
export async function assertLiveEscrowFresh(publicUrl, fetchImpl = fetch, delayMs = 2000, protocolAttempts = 20) {
  const url = `${String(publicUrl).replace(/\/+$/, "")}/v1/escrow/capabilities`;
  // A repin updates Worker bindings immediately in the API, but the live Durable Object isolate
  // can serve the previous env + 10s display cache for a few minutes during rollout propagation.
  const protocolDelayMs = delayMs === 0 ? 0 : Math.max(delayMs, 15000);
  let transportErrors = 0;
  let protocolMismatches = 0;
  for (;;) {
    let response;
    try {
      response = await fetchImpl(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { Accept: "application/json" } });
    } catch {
      if (++transportErrors >= 3) fail("ESCROW_CAPABILITIES_UNAVAILABLE");
      await new Promise(r => setTimeout(r, delayMs));
      continue;
    }
    if (!response.ok) {
      if (++transportErrors >= 3) fail("ESCROW_CAPABILITIES_HTTP_ERROR");
      await new Promise(r => setTimeout(r, delayMs));
      continue;
    }
    const data = await response.json();
    if (data?.freshness?.code === "ESCROW_PROTOCOL_CHANGED") {
      if (++protocolMismatches >= protocolAttempts) fail("ESCROW_PROTOCOL_CHANGED");
      await new Promise(r => setTimeout(r, protocolDelayMs));
      continue;
    }
    return data;
  }
}
async function get(url, token, fetchImpl) {
  const response = await fetchImpl(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (!response.ok) fail("READ_ONLY_PREFLIGHT_HTTP_ERROR");
  return response.json(); // Never print provider responses, credentials or secret values.
}
export async function assertGitHub(env, fetchImpl) {
  if (env.WORKER_DEPLOY_ENABLED !== "true" || env.GITHUB_ACTIONS !== "true" ||
      env.GITHUB_EVENT_NAME !== "workflow_run" || env.GITHUB_REPOSITORY !== REPO ||
      !/^[0-9a-f]{40}$/.test(env.DEPLOY_SHA ?? "") || !/^\d+$/.test(env.CI_RUN_ID ?? "") ||
      !env.GITHUB_TOKEN) fail("DEPLOY_REQUIRES_APPROVED_MAIN_WORKFLOW");
  const base = `https://api.github.com/repos/${REPO}`;
  const [environment, main, run] = await Promise.all([
    get(`${base}/environments/production`, env.GITHUB_TOKEN, fetchImpl),
    get(`${base}/git/ref/heads/main`, env.GITHUB_TOKEN, fetchImpl),
    get(`${base}/actions/runs/${env.CI_RUN_ID}`, env.GITHUB_TOKEN, fetchImpl),
  ]);
  assertProductionEnvironment(environment);
  if (main.object?.sha !== env.DEPLOY_SHA || run.head_sha !== env.DEPLOY_SHA || run.event !== "push" ||
      run.head_branch !== "main" || run.name !== "native-and-reference-checks" ||
      run.repository?.full_name !== REPO || run.status !== "completed" || run.conclusion !== "success")
    fail("DEPLOY_REQUIRES_CURRENT_GREEN_MAIN");
}
export async function inspectLive(token, fetchImpl) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${WORKER}`;
  const cf = async path => {
    const response = await get(base + path, token, fetchImpl);
    if (response.success !== true || !response.result) fail("CLOUDFLARE_PREFLIGHT_FAILED");
    return response.result;
  };
  const [deployments, settings] = await Promise.all([cf("/deployments"), cf("/settings")]);
  const active = deployments.deployments?.[0];
  if (!active?.id || active.versions?.length !== 1 || active.versions[0].percentage !== 100 ||
      !/^[0-9a-f-]{36}$/.test(active.versions[0].version_id)) fail("AMBIGUOUS_LIVE_VERSION");
  const version = await cf(`/versions/${active.versions[0].version_id}`);
  if (version.id !== active.versions[0].version_id) fail("LIVE_VERSION_MISMATCH");
  return { id: `${active.id}:${version.id}`, bindings: settings.bindings, versionBindings: version.resources?.bindings };
}
export async function liveSnapshot(expected, token, fetchImpl, options) {
  const live = await inspectLive(token, fetchImpl);
  assertBindings(live.bindings, expected, options); assertBindings(live.versionBindings, expected, options);
  if (options?.switches) { assertSwitches(live.bindings, options.switches, options); assertSwitches(live.versionBindings, options.switches, options); }
  return live.id;
}
export function wranglerArgs(configPath, dryRun) {
  return ["node_modules/wrangler/bin/wrangler.js", "deploy", "--config", configPath, "--keep-vars", "--strict",
    ...(dryRun ? ["--dry-run", "--outdir", "./.deploy-dry-run"] : [])];
}
export async function runDeployment({ dryRun, env = process.env, fetchImpl = fetch, run = spawnSync, root = process.cwd() }) {
  const rawConfig = parseConfig(readFileSync(resolve(root, "wrangler.jsonc"), "utf8"));
  const config = productionConfig(rawConfig);
  let expected, preExpected, postExpected, before, repin = null, switches = null;
  if (!dryRun) {
    expected = expectedPolicy(env); switches = expectedSwitches(env);
    if (!env.CLOUDFLARE_API_TOKEN) fail("MISSING_CLOUDFLARE_API_TOKEN");
    await assertGitHub(env, fetchImpl);
    const pre = await inspectLive(env.CLOUDFLARE_API_TOKEN, fetchImpl);
    ({ repin, preExpected, postExpected } = resolvePinTransition(env, expected, rawConfig, pre.bindings, root));
    // Precheck keeps current policy exact, but allows the checkout binding to be absent so this
    // deploy can introduce POA_ESCROW_NEW_NAMES=approved-v1. A wrong present value still fails.
    assertBindings(pre.bindings, preExpected, { allowMissing: ["POA_ESCROW_NEW_NAMES"] });
    assertBindings(pre.versionBindings, preExpected, { allowMissing: ["POA_ESCROW_NEW_NAMES"] });
    assertSwitches(pre.bindings, switches, { allowMissingOn: true }); assertSwitches(pre.versionBindings, switches, { allowMissingOn: true });
    before = pre.id;
    const checkout = checkoutPlan(expected, pre.bindings);
    if (checkout) config.vars = { ...config.vars, ...checkout };
    const optional = switchesPlan(switches, pre.bindings);
    if (optional) config.vars = { ...config.vars, ...optional };
    if (repin) { console.log("REPIN advertised by network-facts; " + await assertAdvertised(repin, fetchImpl, root)); config.vars = { ...config.vars, ...repin }; }
  }
  const path = resolve(root, `.wrangler-production-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    const childEnv = { ...env, WRANGLER_SEND_METRICS: "false" };
    // No PoA private key, policy override, GitHub token, or named Wrangler environment
    // can leak into the child. GitHub environment production is NOT Wrangler --env.
    for (const key of Object.keys(childEnv))
      if (key.startsWith("POA_ESCROW_") || key.startsWith("POA_PRIZE_POOL_") || ["GITHUB_TOKEN", "WRANGLER_ENV"].includes(key)) delete childEnv[key];
    const execute = isDry => {
      const result = run(process.execPath, wranglerArgs(path, isDry), { cwd: root, env: childEnv, stdio: "inherit" });
      if (result.error || result.status !== 0) fail("WRANGLER_COMMAND_FAILED");
    };
    execute(true);
    if (!dryRun) {
      // Approval applies to this exact green SHA. Refuse drift during the local dry-run.
      await assertGitHub(env, fetchImpl);
      if (await liveSnapshot(preExpected, env.CLOUDFLARE_API_TOKEN, fetchImpl, { allowMissing: ["POA_ESCROW_NEW_NAMES"], switches, allowMissingOn: true }) !== before) fail("LIVE_VERSION_CHANGED");
      execute(false);
      // Post-check: the new live version carries exactly the expected policy (new pins after a repin) and does not report ESCROW_PROTOCOL_CHANGED.
      for (let attempt = 1; ; attempt++) {
        try { await liveSnapshot(postExpected, env.CLOUDFLARE_API_TOKEN, fetchImpl, { switches }); break; }
        catch (e) { if (attempt >= 6) throw e; await new Promise(r => setTimeout(r, env.DEPLOY_POSTCHECK_DELAY_MS === "0" ? 0 : 5000)); }
      }
      await assertLiveEscrowFresh(config.vars.PUBLIC_EXPLORER_URL, fetchImpl, env.DEPLOY_POSTCHECK_DELAY_MS === "0" ? 0 : 2000);
    }
  } finally { unlinkSync(path); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["--dry-run", "--deploy"].includes(mode)) fail("USE_DRY_RUN_OR_DEPLOY");
  await runDeployment({ dryRun: mode === "--dry-run" });
}
