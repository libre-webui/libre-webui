/*
 * What the session repository must guarantee, whichever database holds it.
 *
 * The auth middleware relies on these properties being enforced by the SQL
 * itself: a session past its absolute or idle deadline is never returned and
 * never revived, a session keeps its first key, and of two renewals racing
 * from the same credential generation exactly one wins.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function assertAuthSessionRepositoryContract(
  authSessions,
  userId
) {
  const base = Date.now();
  const hour = 60 * 60 * 1000;
  const insert = async (overrides = {}) => {
    const record = {
      id: randomUUID(),
      user_id: userId,
      kind: 'password',
      ip_hash: null,
      user_agent: 'contract-test',
      created_at: base,
      last_seen_at: base,
      expires_at: base + hour,
      revoked_at: null,
      revoked_by: null,
      reauthenticated_at: null,
      binding_key: null,
      token_generation: 0,
      rotated_at: null,
      ...overrides,
    };
    await authSessions.insert(record);
    return record;
  };

  // The hardening columns round-trip with their types intact.
  const stored = await insert({
    reauthenticated_at: base - 5,
    binding_key: '{"crv":"P-256","kty":"EC","x":"x","y":"y"}',
    token_generation: 3,
    rotated_at: base - 7,
  });
  const read = await authSessions.findById(stored.id);
  assert.equal(read.reauthenticated_at, base - 5);
  assert.equal(read.binding_key, stored.binding_key);
  assert.equal(read.token_generation, 3);
  assert.equal(typeof read.token_generation, 'number');
  assert.equal(read.rotated_at, base - 7);

  // A new row starts unbound, at generation zero.
  const fresh = await insert();
  const freshRead = await authSessions.findUsable(fresh.id, base, null);
  assert.equal(freshRead.binding_key, null);
  assert.equal(freshRead.token_generation, 0);
  assert.equal(freshRead.rotated_at, null);
  assert.equal(freshRead.reauthenticated_at, null);

  // Absolute deadline: usable strictly before it, gone at and after it.
  assert.ok(await authSessions.findUsable(fresh.id, base + hour - 1, null));
  assert.equal(
    await authSessions.findUsable(fresh.id, base + hour, null),
    null
  );
  assert.equal(
    await authSessions.findUsable(fresh.id, base + hour + 1, null),
    null
  );

  // Idle deadline: the session must have been used after the cutoff.
  assert.ok(await authSessions.findUsable(fresh.id, base + 10, base - 1));
  assert.equal(await authSessions.findUsable(fresh.id, base + 10, base), null);
  assert.equal(
    await authSessions.findUsable(fresh.id, base + 10, base + 5),
    null
  );
  // A null cutoff means the idle limit is off, not "always idle".
  assert.ok(await authSessions.findUsable(fresh.id, base + 10, null));

  // touch moves the idle deadline for a live session only.
  assert.equal(await authSessions.touch(fresh.id, base + 100, base - 1), true);
  assert.equal(
    (await authSessions.findById(fresh.id)).last_seen_at,
    base + 100
  );
  // Already idle: the write must not bring the session back.
  assert.equal(
    await authSessions.touch(fresh.id, base + 500, base + 200),
    false
  );
  assert.equal(
    (await authSessions.findById(fresh.id)).last_seen_at,
    base + 100
  );
  // Past the absolute deadline: same.
  assert.equal(
    await authSessions.touch(fresh.id, base + hour + 5, null),
    false
  );
  assert.equal(
    (await authSessions.findById(fresh.id)).last_seen_at,
    base + 100
  );

  // A revoked session is unusable and cannot be touched or confirmed.
  const revoked = await insert();
  assert.equal(await authSessions.revoke(revoked.id, base + 1, userId), true);
  assert.equal(await authSessions.findUsable(revoked.id, base + 2, null), null);
  assert.equal(await authSessions.touch(revoked.id, base + 2, null), false);
  assert.equal(
    await authSessions.markReauthenticated(revoked.id, base + 2),
    false
  );
  assert.equal(await authSessions.bindKey(revoked.id, 'key', base + 2), false);
  assert.equal(
    await authSessions.advanceGeneration(revoked.id, 0, base + 2),
    false
  );

  // An identity confirmation is stamped on a live session only.
  assert.equal(
    await authSessions.markReauthenticated(fresh.id, base + 50),
    true
  );
  assert.equal(
    (await authSessions.findById(fresh.id)).reauthenticated_at,
    base + 50
  );
  const expired = await insert({ expires_at: base + 10 });
  assert.equal(
    await authSessions.markReauthenticated(expired.id, base + 10),
    false
  );
  assert.equal(await authSessions.bindKey(expired.id, 'key', base + 10), false);
  assert.equal(
    await authSessions.advanceGeneration(expired.id, 0, base + 10),
    false
  );

  // A session keeps its first key, and binding retires the earlier
  // credential by moving to the next generation.
  const bindable = await insert();
  assert.equal(
    await authSessions.bindKey(bindable.id, 'first-key', base + 20),
    true
  );
  let bound = await authSessions.findById(bindable.id);
  assert.equal(bound.binding_key, 'first-key');
  assert.equal(bound.token_generation, 1);
  assert.equal(bound.rotated_at, base + 20);
  assert.equal(
    await authSessions.bindKey(bindable.id, 'second-key', base + 30),
    false
  );
  bound = await authSessions.findById(bindable.id);
  assert.equal(bound.binding_key, 'first-key');
  assert.equal(bound.token_generation, 1);

  // Renewal is compare-and-swap on the generation.
  assert.equal(
    await authSessions.advanceGeneration(bindable.id, 0, base + 40),
    false,
    'a stale generation cannot advance the session'
  );
  assert.equal(
    await authSessions.advanceGeneration(bindable.id, 1, base + 40),
    true
  );
  bound = await authSessions.findById(bindable.id);
  assert.equal(bound.token_generation, 2);
  assert.equal(bound.rotated_at, base + 40);
  assert.equal(
    await authSessions.advanceGeneration(bindable.id, 1, base + 41),
    false,
    'the same generation advances once'
  );

  // Two renewals racing from one generation: exactly one wins.
  const raced = await Promise.all([
    authSessions.advanceGeneration(bindable.id, 2, base + 50),
    authSessions.advanceGeneration(bindable.id, 2, base + 51),
    authSessions.advanceGeneration(bindable.id, 2, base + 52),
  ]);
  assert.equal(raced.filter(Boolean).length, 1);
  assert.equal((await authSessions.findById(bindable.id)).token_generation, 3);

  // Two key registrations racing on one session: exactly one wins.
  const contested = await insert();
  const bids = await Promise.all([
    authSessions.bindKey(contested.id, 'key-a', base + 60),
    authSessions.bindKey(contested.id, 'key-b', base + 61),
  ]);
  assert.equal(bids.filter(Boolean).length, 1);
  const winner = await authSessions.findById(contested.id);
  assert.ok(winner.binding_key === 'key-a' || winner.binding_key === 'key-b');
  assert.equal(winner.token_generation, 1);
}
