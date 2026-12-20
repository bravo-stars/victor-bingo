const test = require("node:test");
const assert = require("node:assert/strict");
const { nextWeekendSlot, isFullZigWinner, isPurchaseOpen, calculateSettlement, calculateNoWinnerSettlement } = require("../src/super-game");

test("Full Zig requires every one of the 24 numbered cells and latest ball", () => {
  const card = Array.from({length:5},(_,r)=>Array.from({length:5},(_,c)=>r*5+c+1));
  card[2][2] = 0;
  const called = new Set(card.flat().filter(n=>n!==0));
  assert.equal(isFullZigWinner(card,called,24),true);
  called.delete(24);
  assert.equal(isFullZigWinner(card,called,24),false);
  called.add(24);
  called.delete(23);
  assert.equal(isFullZigWinner(card,called,23),false);
});

test("80/20 settlement preserves every cent for one winner", () => {
  assert.deepEqual(calculateSettlement(5000,1),{
    grossCents:5000,houseShareCents:1000,winnerPoolCents:4000,prizeSharesCents:[4000],carryoverCents:0
  });
});

test("80% prize pool is split equally with deterministic remainder cents", () => {
  const result=calculateSettlement(10000,3);
  assert.equal(result.houseShareCents,2000);
  assert.equal(result.winnerPoolCents,8000);
  assert.deepEqual(result.prizeSharesCents,[2667,2667,2666]);
  assert.equal(result.houseShareCents+result.prizeSharesCents.reduce((a,b)=>a+b,0),result.grossCents);
});

test("rejects invalid payout inputs", () => {
  assert.throws(()=>calculateSettlement(-1,1),/INVALID_SETTLEMENT/);
  assert.throws(()=>calculateSettlement(100,0),/INVALID_SETTLEMENT/);
});

test("next round is scheduled for Saturday 11:30 Ethiopia time", () => {
  const next=nextWeekendSlot(new Date("2026-12-18T08:29:00.000Z"));
  assert.equal(next.toISOString(),"2026-12-19T08:30:00.000Z");
});

test("after Saturday's start time, next round is Sunday 11:30 Ethiopia time", () => {
  const next=nextWeekendSlot(new Date("2026-12-19T08:31:00.000Z"));
  assert.equal(next.toISOString(),"2026-12-20T08:30:00.000Z");
});


test("no-winner round sends 20% to House and carries 80% into next round", () => {
  assert.deepEqual(calculateNoWinnerSettlement(5000), {
    grossCents: 5000,
    houseShareCents: 1000,
    carryoverCents: 4000
  });
  assert.deepEqual(calculateNoWinnerSettlement(10001), {
    grossCents: 10001,
    houseShareCents: 2000,
    carryoverCents: 8001
  });
  assert.deepEqual(calculateNoWinnerSettlement(5000, 4000), {
    grossCents: 5000,
    houseShareCents: 1000,
    carryoverCents: 8000
  });
  const nextRound = calculateSettlement(5000, 2, 4000);
  assert.equal(nextRound.houseShareCents, 1000);
  assert.equal(nextRound.winnerPoolCents, 8000);
  assert.deepEqual(nextRound.prizeSharesCents, [4000, 4000]);
  assert.equal(nextRound.carryoverCents, 0, "carryover must be consumed after winners are paid");
});

test("no-winner carryover rejects invalid amounts", () => {
  assert.throws(() => calculateNoWinnerSettlement(-1), /INVALID_SETTLEMENT/);
  assert.throws(() => calculateNoWinnerSettlement(1.5), /INVALID_SETTLEMENT/);
});

test("Cartela purchases are open before the scheduled weekend start", () => {
  const round = {status:"scheduled",scheduled_for:"2026-12-19T08:30:00.000Z"};
  assert.equal(isPurchaseOpen(round,new Date("2026-12-19T08:29:59.000Z")),true);
  assert.equal(isPurchaseOpen(round,new Date("2026-12-19T08:30:00.000Z")),false);
});

test("Cartela purchases remain open only during the 30-second countdown", () => {
  const round = {status:"waiting",countdown_ends_at:"2026-12-19T08:30:30.000Z"};
  assert.equal(isPurchaseOpen(round,new Date("2026-12-19T08:30:01.000Z")),true);
  assert.equal(isPurchaseOpen(round,new Date("2026-12-19T08:30:30.000Z")),false);
  assert.equal(isPurchaseOpen({status:"drawing"},new Date("2026-12-19T08:30:01.000Z")),false);
});
