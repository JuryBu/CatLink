import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PERSONALIZATION, type DirectoryEntity, type MessageSearchHit } from "../api/types.ts";
import {
  filterAndRankBoards,
  groupBoardPostHitsByEntity,
  planCrossMachineBoardSearchTargets,
} from "./boardSearch.ts";

function makeBoard(overrides: Partial<DirectoryEntity>): DirectoryEntity {
  return {
    entity_id: "board:development:b1",
    board_id: "b1",
    title: "测试交流板",
    kind: "board",
    machine_id: "development",
    last_activity_ms: 1_700_000_000_000,
    owner_subscribed: true,
    ...overrides,
  };
}

describe("boardSearch", () => {
  const devBoard = makeBoard({
    entity_id: "board:development:sandbox",
    board_id: "sandbox",
    title: "Sandbox维护交流板",
    machine_id: "development",
    owner_subscribed: false,
    last_activity_ms: 2000,
    members: [
      { alias: "底座总主线", display_name: "云中转底座", workspace: "cloud-relay", machine_id: "development" },
      { alias: "训练巡查员", display_name: "训练机伙伴", workspace: "trainer", machine_id: "training" },
    ],
  });

  const trainBoard = makeBoard({
    entity_id: "board:training:infra",
    board_id: "infra",
    title: "双机基础设施维护协作板",
    machine_id: "training",
    owner_subscribed: true,
    archived: true,
    last_activity_ms: 3000,
    last_preview: "完成双云热切验收",
    members: [{ alias: "猫云维护线", workspace: "catcloud", machine_id: "training" }],
  });

  const convEntity: DirectoryEntity = {
    entity_id: "conv:development:codex:c1",
    title: "普通对话",
    kind: "conversation",
    machine_id: "development",
  };

  it("matches multi-token queries across title, members, machine and status while ignoring non-boards", () => {
    const byMemberAndMachine = filterAndRankBoards([devBoard, trainBoard, convEntity], {
      query: "开发机 底座总主线",
      machineFilter: "all",
      statusFilter: "all",
      personalization: DEFAULT_PERSONALIZATION,
    });
    assert.equal(byMemberAndMachine.length, 1);
    assert.equal(byMemberAndMachine[0].board.entity_id, devBoard.entity_id);
    assert.ok(byMemberAndMachine[0].reasons.includes("member"));
    assert.deepEqual(byMemberAndMachine[0].matchedMembers, ["底座总主线"]);
  });

  it("filters cleanly by machine and board status (active / archived / joined / spectate)", () => {
    const archivedOnly = filterAndRankBoards([devBoard, trainBoard], {
      query: "",
      machineFilter: "all",
      statusFilter: "archived",
      personalization: DEFAULT_PERSONALIZATION,
    });
    assert.deepEqual(archivedOnly.map((r) => r.board.entity_id), [trainBoard.entity_id]);

    const activeOnly = filterAndRankBoards([devBoard, trainBoard], {
      query: "",
      machineFilter: "all",
      statusFilter: "active",
      personalization: DEFAULT_PERSONALIZATION,
    });
    assert.deepEqual(activeOnly.map((r) => r.board.entity_id), [devBoard.entity_id]);

    const spectateOnly = filterAndRankBoards([devBoard, trainBoard], {
      query: "",
      machineFilter: "all",
      statusFilter: "spectate",
      personalization: DEFAULT_PERSONALIZATION,
    });
    assert.deepEqual(spectateOnly.map((r) => r.board.entity_id), [devBoard.entity_id]);

    const trainOnly = filterAndRankBoards([devBoard, trainBoard], {
      query: "",
      machineFilter: "training",
      statusFilter: "all",
      personalization: DEFAULT_PERSONALIZATION,
    });
    assert.deepEqual(trainOnly.map((r) => r.board.entity_id), [trainBoard.entity_id]);
  });

  it("surfaces boards matched purely via cross-machine remote post hits and groups/dedupes hits", () => {
    const hitsA: MessageSearchHit[] = [
      {
        msg_id: "p1",
        entity_id: trainBoard.entity_id,
        body: "修复 OOM 熔断阈值",
        snippet: "修复 OOM 熔断阈值",
        sender_title: "猫云维护线",
        created_at_ms: 5000,
        floor_number: 18,
      },
      {
        msg_id: "c1",
        entity_id: convEntity.entity_id,
        body: "普通对话OOM",
        snippet: "普通对话OOM",
        sender_title: "助手",
        created_at_ms: 6000,
      },
    ];
    const hitsB: MessageSearchHit[] = [
      {
        msg_id: "p1",
        entity_id: trainBoard.entity_id,
        body: "修复 OOM 熔断阈值",
        snippet: "修复 OOM 熔断阈值",
        sender_title: "猫云维护线",
        created_at_ms: 5000,
        floor_number: 18,
      },
    ];
    const grouped = groupBoardPostHitsByEntity([hitsA, hitsB]);
    assert.deepEqual(Object.keys(grouped), [trainBoard.entity_id]);
    assert.equal(grouped[trainBoard.entity_id].length, 1);

    const ranked = filterAndRankBoards([devBoard, trainBoard], {
      query: "OOM",
      machineFilter: "all",
      statusFilter: "all",
      personalization: DEFAULT_PERSONALIZATION,
      postHitsByBoard: grouped,
    });
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].board.entity_id, trainBoard.entity_id);
    assert.ok(ranked[0].reasons.includes("post"));
    assert.equal(ranked[0].postHits[0].floor_number, 18);
  });

  it("plans cross-machine targets for both 5G per-machine header mode and LAN single-gateway mode", () => {
    const plan5g = planCrossMachineBoardSearchTargets({
      entities: [devBoard, trainBoard, convEntity],
      onlineMachines: ["development", "training"],
      primaryMachineId: "development",
      machineFilter: "all",
      supportsPerMachineTargetHeader: true,
    });
    assert.deepEqual(plan5g.targetMachines, ["development", "training"]);
    assert.deepEqual(plan5g.fallbackBoardEntityIds, []);

    const planLan = planCrossMachineBoardSearchTargets({
      entities: [devBoard, trainBoard, convEntity],
      onlineMachines: ["development", "training"],
      primaryMachineId: "development",
      machineFilter: "all",
      supportsPerMachineTargetHeader: false,
    });
    assert.deepEqual(planLan.targetMachines, ["development"]);
    assert.deepEqual(planLan.fallbackBoardEntityIds, [trainBoard.entity_id]);

    const planLanTrainFilter = planCrossMachineBoardSearchTargets({
      entities: [devBoard, trainBoard],
      onlineMachines: ["development", "training"],
      primaryMachineId: "development",
      machineFilter: "training",
      supportsPerMachineTargetHeader: false,
    });
    assert.deepEqual(planLanTrainFilter.targetMachines, []);
    assert.deepEqual(planLanTrainFilter.fallbackBoardEntityIds, [trainBoard.entity_id]);

    // R1 regression: 5G single-machine filter where target machine is offline MUST NOT fall back to primaryMachineId
    const plan5gOfflineFiltered = planCrossMachineBoardSearchTargets({
      entities: [devBoard, trainBoard],
      onlineMachines: ["training"],
      presenceKnown: true,
      primaryMachineId: "training",
      machineFilter: "development",
      supportsPerMachineTargetHeader: true,
    });
    assert.deepEqual(plan5gOfflineFiltered.targetMachines, []);
    assert.deepEqual(plan5gOfflineFiltered.fallbackBoardEntityIds, []);
    assert.equal(plan5gOfflineFiltered.includeDefaultGlobalScan, false);

    // R1 regression: All machines definitively offline -> zero requests
    const planAllOffline = planCrossMachineBoardSearchTargets({
      entities: [devBoard, trainBoard],
      onlineMachines: [],
      presenceKnown: true,
      primaryMachineId: "development",
      machineFilter: "all",
      supportsPerMachineTargetHeader: true,
    });
    assert.deepEqual(planAllOffline.targetMachines, []);
    assert.deepEqual(planAllOffline.fallbackBoardEntityIds, []);
    assert.equal(planAllOffline.includeDefaultGlobalScan, false);

    // R1 regression: LAN cold start (primaryMachineId not yet hydrated) preserves default global scan
    const planLanColdStart = planCrossMachineBoardSearchTargets({
      entities: [devBoard, trainBoard],
      onlineMachines: [],
      presenceKnown: false,
      primaryMachineId: null,
      machineFilter: "all",
      supportsPerMachineTargetHeader: false,
    });
    assert.equal(planLanColdStart.includeDefaultGlobalScan, true);
  });

  it("handles legacy L_board entity IDs cleanly in post hit grouping", () => {
    const grouped = groupBoardPostHitsByEntity([
      [
        {
          msg_id: "legacy_1",
          entity_id: "L_board_legacy_room",
          body: "历史板子帖子",
          snippet: "历史板子帖子",
          sender_title: "成员",
          created_at_ms: 9999,
        },
      ],
    ]);
    assert.deepEqual(Object.keys(grouped), ["L_board_legacy_room"]);
  });
});
