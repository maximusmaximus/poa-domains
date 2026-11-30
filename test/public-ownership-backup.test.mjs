import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPublicOwnershipBackup,
  checkMonotonicity,
  csvEscape,
  safeDomainFilePath,
  verifyPublicOwnershipBackup,
  writePublicOwnershipBackup,
} from "../scripts/public-ownership-backup.mjs";
import { buildProductionBundle } from "../dist/src/pages-build.js";

function sampleStatePayload(overrides = {}) {
  const alice = "poa15kUYz7V59rd1zY12bp1Kvnx5HWjYhTeS6o74uu9KUXCC";
  const bob = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
  return {
    stateHash: "a".repeat(64),
    observedServerTime: 1796080000,
    state: {
      revision: 1,
      configHash: "b".repeat(64),
      sequence: 100,
      time: 1796080000,
      primaryNames: { [alice]: "ai", [bob]: "🚀" },
      names: {
        ai: { activeId: "deed-ai", generation: 1 },
        "shop.ai": { activeId: "deed-shop-ai", generation: 1 },
        "🚀": { activeId: "deed-rocket", generation: 1 },
        "vip.🚀": { activeId: "deed-vip-rocket", generation: 1 },
        con: { activeId: "deed-con", generation: 1 },
      },
      deeds: {
        "deed-ai": {
          id: "deed-ai",
          name: "ai",
          generation: 1,
          owner: alice,
          ownerVersion: 2,
          version: 3,
          parentId: null,
          rights: "permanent",
          rightsHash: "c".repeat(64),
          expiry: null,
          renewals: 0,
          retired: false,
          profileResetAt: 1,
          metadata: [
            {
              cid: "bafkreioldpriorholder0000000000000000000000000000000000000001",
              document: { schema: "poa-domains.profile.v1", name: "ai", description: "Old holder bio" },
            },
            {
              cid: "bafkreinewholder0000000000000000000000000000000000000000002",
              document: {
                schema: "poa-domains.profile.v1",
                version: 1,
                name: "ai",
                description: "=Active profile, \"quoted\"\nsecond line",
                poa: alice,
                btc: "bc1qexample",
                eth: "0x0000000000000000000000000000000000000001",
                image: "ipfs://bafkreid2d7fvnbq6n5lg4w6dpk3gzmkm2hsbfvfbswzxdwm22mfp535u6e",
              },
            },
          ],
          records: [{ type: "service", url: "https://ai.example" }],
          recordsVersion: 1,
          lock: null,
          encumbranceVersion: 0,
          previousFields: [{ owner: bob, ownerVersion: 1, transferredAt: 1796000000, records: [], profile: null }],
        },
        "deed-shop-ai": {
          id: "deed-shop-ai",
          name: "shop.ai",
          generation: 1,
          owner: bob,
          ownerVersion: 1,
          version: 1,
          parentId: "deed-ai",
          rights: "permanent",
          rightsHash: "d".repeat(64),
          expiry: null,
          renewals: 0,
          retired: false,
          metadata: [
            {
              cid: "bafkreishop0000000000000000000000000000000000000000000000003",
              document: { schema: "poa-domains.metadata.v1", name: "shop.ai", description: "Subdomain under ai" },
            },
          ],
          records: [],
          recordsVersion: 0,
          lock: null,
          encumbranceVersion: 0,
        },
        "deed-rocket": {
          id: "deed-rocket",
          name: "🚀",
          generation: 1,
          owner: bob,
          ownerVersion: 1,
          version: 1,
          parentId: null,
          rights: "permanent",
          rightsHash: "e".repeat(64),
          expiry: null,
          renewals: 0,
          retired: false,
          metadata: [
            {
              cid: "bafkreirocket0000000000000000000000000000000000000000000004",
              document: {
                schema: "poa-domains.profile.v1",
                version: 1,
                name: "🚀",
                description: "Rocket emoji domain",
                poa: bob,
                btc: null,
                eth: null,
                image: "https://pub-fc606df28da84dbabc0f8782d8ab944e.r2.dev/poa-domains/rocket.png",
              },
            },
          ],
          records: [],
          recordsVersion: 0,
          lock: null,
          encumbranceVersion: 0,
        },
        "deed-vip-rocket": {
          id: "deed-vip-rocket",
          name: "vip.🚀",
          generation: 1,
          owner: alice,
          ownerVersion: 1,
          version: 1,
          parentId: "deed-rocket",
          rights: "permanent",
          rightsHash: "f".repeat(64),
          expiry: null,
          renewals: 0,
          retired: false,
          metadata: [],
          records: [],
          recordsVersion: 0,
          lock: null,
          encumbranceVersion: 0,
        },
        "deed-con": {
          id: "deed-con",
          name: "con",
          generation: 1,
          owner: alice,
          ownerVersion: 1,
          version: 1,
          parentId: null,
          rights: "permanent",
          rightsHash: "1".repeat(64),
          expiry: null,
          renewals: 0,
          retired: false,
          profileResetAt: 1,
          metadata: [
            {
              cid: "bafkreireset00000000000000000000000000000000000000000000005",
              document: { schema: "poa-domains.profile.v1", name: "con", description: "Prior holder only" },
            },
          ],
          records: [],
          recordsVersion: 0,
          lock: null,
          encumbranceVersion: 0,
        },
      },
      ...overrides,
    },
  };
}

test("safeDomainFilePath shards ASCII roots, groups subdomains with parents, escapes Windows reserved names, and encodes emoji deterministically", () => {
  assert.equal(safeDomainFilePath("ai"), "domains/ai/ai.json");
  assert.equal(safeDomainFilePath("shop.ai"), "domains/ai/shop.ai.json");
  assert.equal(safeDomainFilePath("a"), "domains/a_/a.json");
  assert.equal(safeDomainFilePath("con"), "domains/co/_con.json");
  assert.equal(safeDomainFilePath("🚀"), "domains/_emoji/1f/u1f680.json");
  assert.equal(safeDomainFilePath("vip.🚀"), "domains/_emoji/1f/vip.u1f680.json");
  assert.throws(() => safeDomainFilePath("../bad"), /INVALID_DOMAIN_NAME/);
  assert.throws(() => safeDomainFilePath("a.b.c"), /UNSUPPORTED_DOMAIN_DEPTH/);
  assert.equal(csvEscape("=SUM(A1)", { neutralizeFormula: true }), "'=SUM(A1)");
  assert.equal(csvEscape('a,"b"\nc'), '"a,""b""\nc"');
});

test("buildPublicOwnershipBackup writes verifiable snapshot, honors profileResetAt, catches tampering and enforces monotonicity", () => {
  const payload = sampleStatePayload();
  const bundle = buildPublicOwnershipBackup(payload, {
    capturedAt: "2026-11-30T22:00:00.000Z",
    sourceUrl: "https://poadomains.link/v1/state",
  });

  assert.equal(bundle.manifest.sequence, 100);
  assert.equal(bundle.manifest.counts.active, 5);
  assert.equal(bundle.manifest.counts.roots, 3);
  assert.equal(bundle.manifest.counts.subdomains, 2);
  assert.equal(bundle.manifest.counts.uniqueHolders, 2);
  assert.equal(bundle.manifest.counts.primaryNames, 2);
  assert.equal(bundle.manifest.counts.withProfile, 2);
  assert.equal(bundle.manifest.counts.withImageUri, 2);
  assert.equal(bundle.manifest.counts.withRecords, 1);

  // `ai` has profileResetAt=1: version 1 archived, version 2 active
  const ai = bundle.ownership.domains.find((d) => d.name === "ai");
  assert.equal(ai.isPrimary, true);
  assert.equal(ai.currentProfile.btc, "bc1qexample");
  assert.equal(ai.metadataHistory[0].archived, true);
  assert.equal(ai.metadataHistory[1].archived, false);
  // `con` has profileResetAt=1 with only 1 entry: currentProfile MUST be null (not stale prior holder!)
  const con = bundle.ownership.domains.find((d) => d.name === "con");
  assert.equal(con.currentProfile, null);
  assert.equal(con.metadataHistory.length, 1);
  assert.equal(con.metadataHistory[0].archived, true);

  // CSV formula neutralization protects spreadsheets while JSON keeps verbatim text
  assert.match(bundle.csv, /"'=Active profile, ""quoted""\nsecond line"/);

  // Monotonicity checks
  assert.equal(checkMonotonicity(null, bundle.manifest).action, "write");
  assert.equal(checkMonotonicity(bundle.manifest, bundle.manifest).action, "skip");
  assert.equal(checkMonotonicity(bundle.manifest, bundle.manifest, { force: true }).action, "write");
  assert.throws(
    () => checkMonotonicity({ ...bundle.manifest, sequence: 101 }, bundle.manifest),
    /SEQUENCE_REGRESSION/,
  );
  assert.throws(
    () => checkMonotonicity({ ...bundle.manifest, sequence: 99, counts: { active: 100 } }, bundle.manifest),
    /UNEXPECTED_ACTIVE_DROP/,
  );

  // Write, verify, and detect tamper + unindexed extra file
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poa-public-backup-test-"));
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), "poa-production-pages-test-"));
  const prevEnv = process.env.POA_REGISTRY_BACKUP_DIR;
  try {
    const res = writePublicOwnershipBackup(dir, bundle);
    assert.equal(res.status, "verified");
    assert.equal(res.fileCount, 9);

    // buildProductionBundle embeds and SHA-256-verifies live backup when POA_REGISTRY_BACKUP_DIR is set
    process.env.POA_REGISTRY_BACKUP_DIR = dir;
    buildProductionBundle(siteDir);
    const bundledOwnership = JSON.parse(fs.readFileSync(path.join(siteDir, "registry/ownership.json"), "utf8"));
    assert.equal(bundledOwnership.sequence, 100);
    assert.equal(bundledOwnership.domains.length, 5);

    // Extra unindexed file under domains/ fails verify
    const rogue = path.join(dir, "domains/ai/rogue.json");
    fs.writeFileSync(rogue, "{}\n", "utf8");
    assert.throws(() => verifyPublicOwnershipBackup(dir), /UNINDEXED_DOMAIN_FILE/);
    fs.unlinkSync(rogue);

    // Tampered ownership.json fails both verifyPublicOwnershipBackup and buildProductionBundle
    fs.appendFileSync(path.join(dir, "ownership.json"), " ");
    assert.throws(() => verifyPublicOwnershipBackup(dir), /BYTE_LENGTH_MISMATCH|SHA256_MISMATCH/);
    assert.throws(() => buildProductionBundle(siteDir), /REGISTRY_BACKUP_DIGEST/);
  } finally {
    if (prevEnv === undefined) delete process.env.POA_REGISTRY_BACKUP_DIR;
    else process.env.POA_REGISTRY_BACKUP_DIR = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(siteDir, { recursive: true, force: true });
  }
});

test("buildPublicOwnershipBackup rejects secret key material fail-closed", () => {
  const bad = sampleStatePayload();
  bad.state.deeds["deed-ai"].metadata[1].document.description = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw";
  assert.throws(() => buildPublicOwnershipBackup(bad), /SECRET_PATTERN_REJECTED/);
});
