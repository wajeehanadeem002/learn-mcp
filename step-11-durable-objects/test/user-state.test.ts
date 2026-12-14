/**
 * The UserState Durable Object (step 11): whose object a user gets, and what
 * the draft does. These call the real object in the Workers runtime.
 *
 * Objects keep their storage for the whole file, so every test makes up its
 * own user: two tests sharing one would share a draft.
 */
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userState } from "../src/state";
import { DRAFT_TTL_HOURS, MAX_DRAFT_LINES, WRITE_LIMIT, type WriteCallResult } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant";

let made = 0;
const newUser = () => ({ orgId: `Org${++made}`, userId: `User${made}` });

describe("whose object it is", () => {
  it("never shares an object between two users with the same user ID in different companies", async () => {
    const inA = { orgId: "CompanyA", userId: "SameUser" };
    const inB = { orgId: "CompanyB", userId: "SameUser" };
    expect(userState(inA).id.equals(userState(inB).id)).toBe(false);

    await userState(inA).updateDraft({ customerId: 1, lines: [{ productId: 10, quantity: 5 }] });
    expect(await userState(inB).getDraft()).toBeNull();

    await userState(inB).updateDraft({ customerId: 2 });
    await userState(inB).clearDraft();
    expect(await userState(inA).getDraft()).toMatchObject({ customerId: 1, lines: [{ productId: 10, quantity: 5 }] });
  });

  it("never shares an object between two users in the same company", async () => {
    const one = newUser();
    const two = { ...one, userId: "Colleague" };
    await userState(one).updateDraft({ customerId: 1 });
    expect(await userState(two).getDraft()).toBeNull();
  });

  it("gives the same user the same object every time, named from the company and user", async () => {
    const user = newUser();
    await userState(user).updateDraft({ customerId: 7 });
    expect(await userState({ ...user }).getDraft()).toMatchObject({ customerId: 7 });
    await runInDurableObject(userState(user), (_instance, state) => {
      expect(state.id.name).toBe(`org:${user.orgId}:user:${user.userId}`);
      expect(state.id.name).toBe(tenantObjectName(user));
    });
  });

  it("refuses an ID that could pose as another company's or user's name", () => {
    expect(() => userState({ orgId: "CompanyA:user:SameUser", userId: "x" })).toThrow();
    expect(() => userState({ orgId: "CompanyA", userId: "x:org:CompanyB" })).toThrow();
    expect(() => userState({ orgId: "", userId: "SameUser" })).toThrow();
  });
});

describe("the draft", () => {
  it("builds up over several calls, setting quantities rather than adding to them", async () => {
    const state = userState(newUser());
    expect(await state.getDraft()).toBeNull();

    await state.updateDraft({ customerId: 3, lines: [{ productId: 1, quantity: 2 }, { productId: 2, quantity: 4 }] });
    const again = { lines: [{ productId: 1, quantity: 6 }] };
    await state.updateDraft(again);
    await state.updateDraft(again); // a repeated call changes nothing
    const result = await state.updateDraft({ orderedOn: "2026-12-01", lines: [{ productId: 2, quantity: 0 }] });

    expect(result).toMatchObject({
      status: "updated",
      draft: { customerId: 3, orderedOn: "2026-12-01", lines: [{ productId: 1, quantity: 6 }], submitting: false },
    });
  });

  it("keeps the lines in the order they were added", async () => {
    const state = userState(newUser());
    await state.updateDraft({ lines: [{ productId: 9, quantity: 1 }, { productId: 3, quantity: 1 }] });
    await state.updateDraft({ lines: [{ productId: 5, quantity: 1 }, { productId: 9, quantity: 2 }] });
    expect((await state.getDraft())?.lines.map((l) => l.productId)).toEqual([9, 3, 5]);
  });

  it("survives the object being dropped from memory", async () => {
    const state = userState(newUser());
    await state.updateDraft({ customerId: 3, lines: [{ productId: 1, quantity: 2 }] });
    const before = await state.getDraft();
    await evictDurableObject(state);
    expect(await state.getDraft()).toEqual(before);
  });

  it("keeps every edit when calls arrive at the same moment", async () => {
    const user = newUser();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => userState(user).updateDraft({ lines: [{ productId: i + 1, quantity: 1 }] })),
    );
    expect((await userState(user).getDraft())?.lines).toHaveLength(20);
  });

  it("refuses more lines than an order can have, and changes nothing", async () => {
    const state = userState(newUser());
    const lines = Array.from({ length: MAX_DRAFT_LINES }, (_, i) => ({ productId: i + 1, quantity: 1 }));
    await state.updateDraft({ customerId: 1, lines });
    expect(await state.updateDraft({ customerId: 2, lines: [{ productId: 999, quantity: 1 }] })).toEqual({
      status: "too_many_lines",
      max: MAX_DRAFT_LINES,
    });
    expect(await state.getDraft()).toMatchObject({ customerId: 1, lines });
  });

  it("clears the draft, and the next one gets a new draftId", async () => {
    const state = userState(newUser());
    await state.updateDraft({ customerId: 1, lines: [{ productId: 1, quantity: 1 }] });
    const cleared = await state.clearDraft();
    expect(cleared?.customerId).toBe(1);
    expect(await state.getDraft()).toBeNull();
    expect(await state.clearDraft()).toBeNull();

    await state.updateDraft({ customerId: 1 });
    const next = await state.getDraft();
    expect(next?.lines).toEqual([]);
    expect(next?.draftId).not.toBe(cleared?.draftId);
  });
});

describe("submitting", () => {
  it("locks the draft, and a retry gets the same draft and draftId", async () => {
    const state = userState(newUser());
    expect(await state.beginSubmit()).toBeNull(); // nothing to submit

    await state.updateDraft({ customerId: 1, lines: [{ productId: 1, quantity: 1 }] });
    const first = await state.beginSubmit();
    expect(first?.submitting).toBe(true);
    expect(await state.updateDraft({ lines: [{ productId: 2, quantity: 1 }] })).toEqual({ status: "submitting" });
    expect(await state.beginSubmit()).toEqual({ ...first, updatedAt: expect.any(Number) });
  });

  it("unlocks the draft when the order wasn't saved", async () => {
    const state = userState(newUser());
    await state.updateDraft({ customerId: 1 });
    const draft = await state.beginSubmit();
    await state.releaseSubmit(draft!.draftId);
    expect(await state.updateDraft({ customerId: 2 })).toMatchObject({ status: "updated", draft: { draftId: draft!.draftId } });
  });

  it("clears only the draft that was submitted, never a newer one", async () => {
    const state = userState(newUser());
    await state.updateDraft({ customerId: 1 });
    const old = await state.beginSubmit();
    await state.finishSubmit(old!.draftId);
    expect(await state.getDraft()).toBeNull();

    await state.updateDraft({ customerId: 2 });
    await state.finishSubmit(old!.draftId); // a late duplicate
    expect(await state.getDraft()).toMatchObject({ customerId: 2 });
  });
});

describe("clearing a draft left untouched for 24 hours", () => {
  type User = ReturnType<typeof newUser>;
  const DAY = DRAFT_TTL_HOURS * 60 * 60 * 1000;
  const alarmAt = (user: User) => runInDurableObject(userState(user), (_instance, state) => state.storage.getAlarm());
  /** Makes the draft look this old, instead of waiting a day. */
  const age = (user: User, ms: number) =>
    runInDurableObject(userState(user), (_instance, state) => {
      state.storage.sql.exec("UPDATE draft SET updated_at = updated_at - ?", ms);
    });
  /** Runs the alarm now, as Cloudflare would when it is due. False if none was set. */
  const ring = (user: User) => runDurableObjectAlarm(userState(user));

  it("sets the alarm 24 hours after the last edit, and every edit moves it", async () => {
    const user = newUser();
    expect(await alarmAt(user)).toBeNull();
    for (const customerId of [1, 2]) {
      await new Promise((done) => setTimeout(done, 5));
      await userState(user).updateDraft({ customerId });
      const draft = (await userState(user).getDraft())!;
      expect(draft.customerId).toBe(customerId);
      expect(await alarmAt(user)).toBe(draft.updatedAt + DAY);
    }
  });

  it("clears the draft with no request from the user, even after the object left memory", async () => {
    const user = newUser();
    await userState(user).updateDraft({ customerId: 1, lines: [{ productId: 1, quantity: 2 }] });
    await age(user, DAY);
    await evictDurableObject(userState(user));
    expect(await ring(user)).toBe(true);
    expect(await userState(user).getDraft()).toBeNull();
    expect(await alarmAt(user)).toBeNull(); // nothing left to wake up for

    await userState(user).updateDraft({ customerId: 2 });
    expect((await userState(user).getDraft())?.lines).toEqual([]); // the old lines went too
  });

  it("keeps a draft that isn't 24 hours old yet, and sets the alarm again", async () => {
    const user = newUser();
    await userState(user).updateDraft({ customerId: 1 });
    await age(user, DAY - 60_000);
    const draft = await userState(user).getDraft();
    expect(await ring(user)).toBe(true); // early, or beside an edit
    expect(await userState(user).getDraft()).toEqual(draft);
    expect(await alarmAt(user)).toBe(draft!.updatedAt + DAY);
  });

  it("does no harm when it runs twice, or finds no draft", async () => {
    const user = newUser();
    await userState(user).updateDraft({ customerId: 1 });
    await age(user, DAY);
    await runInDurableObject(userState(user), async (instance) => {
      await instance.alarm();
      await instance.alarm();
    });
    expect(await userState(user).getDraft()).toBeNull();
  });

  it("doesn't count looking at the draft as touching it", async () => {
    const user = newUser();
    await userState(user).updateDraft({ customerId: 1 });
    const due = await alarmAt(user);
    await new Promise((done) => setTimeout(done, 5));
    await userState(user).getDraft();
    expect(await alarmAt(user)).toBe(due);
  });

  it("gives a submit 24 hours of its own, so the alarm can't clear a draft in the middle of one", async () => {
    const user = newUser();
    await userState(user).updateDraft({ customerId: 1 });
    await age(user, DAY - 1);
    await userState(user).beginSubmit();
    await ring(user);
    expect(await userState(user).getDraft()).toMatchObject({ customerId: 1, submitting: true });
  });

  it("removes the alarm when the draft is submitted or cleared", async () => {
    const user = newUser();
    await userState(user).updateDraft({ customerId: 1 });
    await userState(user).clearDraft();
    expect(await ring(user)).toBe(false);

    await userState(user).updateDraft({ customerId: 1 });
    await userState(user).finishSubmit((await userState(user).beginSubmit())!.draftId);
    expect(await ring(user)).toBe(false);
  });

  it("leaves the write limit and everyone else's draft alone", async () => {
    const user = newUser();
    const colleague = { ...user, userId: "Colleague" };
    await Promise.all(Array.from({ length: WRITE_LIMIT }, () => userState(user).takeWriteCall()));
    await userState(user).updateDraft({ customerId: 1 });
    await userState(colleague).updateDraft({ customerId: 2 });
    await age(user, DAY);
    await ring(user);
    expect(await userState(user).getDraft()).toBeNull();
    expect(await userState(user).takeWriteCall()).toMatchObject({ allowed: false });
    expect(await userState(colleague).getDraft()).toMatchObject({ customerId: 2 });
  });
});

describe("the write limit", () => {
  type User = ReturnType<typeof newUser>;
  const take = (user: User, times: number): Promise<WriteCallResult[]> =>
    Promise.all(Array.from({ length: times }, () => userState(user).takeWriteCall()));
  const allowed = (results: WriteCallResult[]) => results.filter((r) => r.allowed).length;
  /** Moves the user's recorded calls into the past, instead of waiting a minute. */
  const age = (user: User, ms: number) =>
    runInDurableObject(userState(user), (_instance, state) => {
      state.storage.sql.exec("UPDATE write_calls SET called_at = called_at - ?", ms);
    });

  it("allows exactly 20 of 25 calls made at the same moment, and says how long to wait", async () => {
    const user = newUser();
    const results = await take(user, 25);
    expect(allowed(results)).toBe(WRITE_LIMIT);
    for (const r of results) {
      if (r.allowed) continue;
      expect(r.retryAfterSeconds).toBeGreaterThan(50);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("slides: only calls from the last 60 seconds count, and the wait is until the oldest leaves", async () => {
    const user = newUser();
    await take(user, 15);
    await age(user, 45_000);
    expect(allowed(await take(user, 6))).toBe(5); // 15 + 5 = 20; a new clock minute wouldn't have helped

    const [refused] = await take(user, 1);
    if (refused!.allowed) throw new Error("expected a refusal");
    expect(refused!.retryAfterSeconds).toBeGreaterThan(5);
    expect(refused!.retryAfterSeconds).toBeLessThanOrEqual(15);

    // After exactly that wait, the 15 old places are free and the 5 newer aren't.
    await age(user, refused!.retryAfterSeconds * 1000);
    expect(allowed(await take(user, 20))).toBe(15);
  });

  it("doesn't count refused calls, so hammering never lengthens the wait", async () => {
    const user = newUser();
    await take(user, 60);
    await age(user, 60_000);
    expect(allowed(await take(user, 25))).toBe(WRITE_LIMIT);
  });

  it("is remembered when the object is dropped from memory", async () => {
    const user = newUser();
    await take(user, WRITE_LIMIT);
    await evictDurableObject(userState(user));
    expect(allowed(await take(user, 1))).toBe(0);
  });

  it("is each user's own, in each company", async () => {
    const user = newUser();
    await take(user, WRITE_LIMIT);
    expect(allowed(await take({ ...user, userId: "Colleague" }, 1))).toBe(1);
    expect(allowed(await take({ ...user, orgId: "OtherCompany" }, 1))).toBe(1);
    expect(allowed(await take(user, 1))).toBe(0);
  });
});

it("is bound to the Worker as USER_STATE", () => {
  expect(env.USER_STATE).toBeDefined();
});
