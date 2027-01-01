// The factory's files read into types. No Node imports here: server/factory-layout.ts does the file work.
export type FactoryPhase = "spec" | "design" | "build" | "test" | "review" | "ship" | "done";
export type FactoryKind = "scout" | "scout-fix" | "ship";
// Set when the slice has gone as far as the factory takes it: after a clean review (scout) or green CI (ship), or `blocked`
// when it cannot go on without the manager.
export type SliceReady = "" | "review" | "ci" | "blocked";

export type SliceState = {
  phase: FactoryPhase;
  seat: string;
  agent: string;
  attempt: number;
  worktree: string;
  // The Paseo workspace holding the worktree; empty when none is on record.
  workspace: string;
  story: string;
  kind: FactoryKind;
  // A subtraction-gate slice (`shape: subtract`): while it is open, its mission's not-started slices are held.
  subtract: boolean;
  // Another pipeline's slice (`pipeline: external`): the factory never runs it, restarts it or waits on it.
  external: boolean;
  depends: string[];
  run: boolean;
  design: boolean;
  ready: SliceReady;
  approve: "" | "plan";
  // quickpress-rea auto plan gate, or manual plan approval relayed once.
  auto_approved: "" | "plan";
  plan_approved: "" | "on";
  pr: string;
  // The cause the manager was last told holds the slice (`blocked dependency X`, `unknown dependency Y`); empty when none.
  held: string;
  // The last error `pass` caught for this slice (first line, trimmed); a second equal one blocks the slice, a clean pass clears it.
  tick_error: string;
  // The Jira key this slice's work belongs to (`ABC-12`); empty when it has none. Only a well-formed key counts.
  jira: string;
  // When the slice's PR was seen merged (the PR's merged-at time); empty until then.
  merged: string;
  // `plan` or `plan@<agent>` once the manager was told this slice's plan awaits approval; not cleared on approve.
  steered: string;
  // The manager's word that a slice is finished (a scout slice has no merge to wait for): the close pass archives its workspace.
  close: boolean;
  // The close pass archived the slice's workspace.
  archived: boolean;
  // The manager was told the archive is held back by a running agent.
  archive_held: boolean;
  // The slice's wp-env Docker stacks were removed after it finished (or it had none).
  wp_env_cleaned: boolean;
  // Extra folders (comma list) the slice's seats may work in besides the worktree, such as an E2E build folder. A permission
  // prompt scoped to these, the worktree or the slice folder is answered by the tick.
  paths: string[];
  // The permission prompt the seat waits on that the tick would not answer: its request id, what it asks and why it was not
  // auto-approved, and when the tick first saw it. Empty when none.
  prompt: string;
  prompt_what: string;
  prompt_since: string;
  // The last steer about that prompt the manager received: `asked` when first seen, `stalled` once it waited past the limit.
  prompt_steered: "" | "asked" | "stalled";
  // When the slice entered its current phase; the stall timeout compares against this.
  phase_since: string;
  // When the tick first saw the seat agent idle while the slice still expected work.
  idle_since: string;
  // Set after a build seat is nudged once for missing proof.
  build_nudged: boolean;
  // REA scouts: how many `build-done` lines proof.md had when the last build round finished; a new round needs one more.
  build_done_seen?: number;
  // `stuck` when the round cap or stuck triage stopped the slice (`stuck_reason` says why, `stuck.md` has the report).
  hold?: string;
  stuck_reason?: string;
  // What the setup check found not answering, while the slice waits on its setup rather than its code.
  setup_hold?: string;
  // The last stall recovery the tick logged for the digest.
  stall: string;
  // The worktree HEAD after the tick committed a finished build.
  head: string;
  // The git repo this slice's workspace is made from (absolute or `~` path); empty uses its mission's `repo`, else the factory root.
  repo: string;
};

export type FactorySlice = { id: string; mission: string; state: SliceState; spec: string; design: string; proof: string };
// `manager` is an optional Paseo agent id for this mission's manager; empty uses `manager.md`. `model` is the
// `provider/model` that manager is created on; empty uses `manager.md`'s.
// `repo` is an optional absolute or `~` path to the git repo its slices are built in; empty uses the factory root.
// `subtractionOff`: mission.md says `subtraction_gate: off`, so the gate files nothing and holds nothing.
export type FactoryMission = { id: string; outcome: string; manager: string; model?: string; repo: string; subtractionOff?: boolean; slices: FactorySlice[] };
export type FactorySeat = { role: string; profile: string; skills: string[]; agent: string; notes: string };
// The manager file's settings. `model` is the manager session's `provider/model` (empty: the manager is refused, see `missingManagerModel`), `paths`
// the extra folders every slice's seats may work in, and `promptMinutes` how long a seat may wait on a permission prompt
// before the manager hears it is stalled.
// `seatRoute`: the three factory-seat model routing levers (OG-S10), each on unless manager.md says `off`.
export type SeatRoute = { ladder: boolean; small: boolean; r2: boolean };
export type FactoryManager = { agent: string; model: string; paths: string[]; promptMinutes: number; seatRoute: SeatRoute };
export type Factory = {
  project: string;
  manager: FactoryManager;
  culture: string;
  seats: FactorySeat[];
  missions: FactoryMission[];
};

const PHASES: FactoryPhase[] = ["spec", "design", "build", "test", "review", "ship", "done"];
// A Jira issue key: project letters or digits, a dash, the number.
export const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const list = (value: string | undefined) => (value ? value.split(",").map((part) => part.trim()).filter(Boolean) : []);

export function parseSliceState(fields: Record<string, string>): SliceState {
  const attempt = Number(fields.attempt);
  return {
    phase: PHASES.find((phase) => phase === fields.phase) ?? "spec",
    seat: fields.seat ?? "",
    agent: fields.agent ?? "",
    attempt: Number.isInteger(attempt) && attempt >= 0 ? attempt : 0,
    worktree: fields.worktree ?? "",
    workspace: fields.workspace ?? "",
    story: fields.story ?? "",
    kind: fields.kind === "ship" ? "ship" : fields.kind === "scout-fix" ? "scout-fix" : "scout",
    subtract: fields.shape === "subtract",
    external: fields.pipeline === "external",
    depends: list(fields.depends),
    run: fields.run === "on",
    design: fields.design === "on",
    ready: fields.ready === "review" || fields.ready === "ci" || fields.ready === "blocked" ? fields.ready : "",
    approve: fields.approve === "plan" ? "plan" : "",
    auto_approved: fields.auto_approved === "plan" ? "plan" : "",
    plan_approved: fields.plan_approved === "on" ? "on" : "",
    pr: fields.pr ?? "",
    held: fields.held ?? "",
    tick_error: fields.tick_error ?? "",
    jira: TICKET_KEY.test(fields.jira ?? "") ? fields.jira : "",
    merged: fields.merged ?? "",
    steered:
      fields.steered === "plan" || (fields.steered ?? "").startsWith("plan@") ? (fields.steered ?? "") : "",
    close: fields.close === "on",
    archived: fields.archived === "on",
    archive_held: fields.archive_held === "on",
    wp_env_cleaned: fields.wp_env_cleaned === "on",
    paths: list(fields.paths),
    prompt: fields.prompt ?? "",
    prompt_what: fields.prompt_what ?? "",
    prompt_since: fields.prompt_since ?? "",
    prompt_steered: fields.prompt_steered === "asked" || fields.prompt_steered === "stalled" ? fields.prompt_steered : "",
    phase_since: fields.phase_since ?? "",
    idle_since: fields.idle_since ?? "",
    build_nudged: fields.build_nudged === "on",
    ...(Number(fields.build_done_seen) > 0 ? { build_done_seen: Number(fields.build_done_seen) } : {}),
    ...(fields.hold ? { hold: fields.hold } : {}),
    ...(fields.stuck_reason ? { stuck_reason: fields.stuck_reason } : {}),
    ...(fields.setup_hold ? { setup_hold: fields.setup_hold } : {}),
    stall: fields.stall ?? "",
    head: fields.head ?? "",
    repo: fields.repo ?? "",
  };
}

// How long a seat may wait on a permission prompt before the manager hears it is stalled, when manager.md sets none.
export const PROMPT_MINUTES = 10;

export function parseManager(fields: Record<string, string>): FactoryManager {
  const minutes = Number(fields.prompt_minutes);
  return {
    agent: fields.agent ?? "",
    model: fields.model ?? "",
    paths: list(fields.paths),
    promptMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : PROMPT_MINUTES,
    seatRoute: {
      ladder: fields.seat_route_ladder !== "off",
      small: fields.seat_route_small !== "off",
      r2: fields.seat_route_r2 !== "off",
    },
  };
}

export const parseSeat = (role: string, fields: Record<string, string>, body: string): FactorySeat => ({
  role,
  profile: fields.profile ?? "",
  skills: list(fields.skills),
  agent: fields.agent ?? "",
  notes: body,
});

const isDone = (slice: FactorySlice) => slice.proof.trim() !== "" && (slice.state.ready === "review" || slice.state.ready === "ci");

// The mission's open subtraction slice that is holding its not-started slices: not merged and still able to run (`run: on`,
// no `hold:`, not `ready: blocked`). A stuck, blocked or switched-off one releases the hold, as does `subtraction_gate: off`.
const subtractionOpen = (mission: FactoryMission): FactorySlice | undefined =>
  mission.subtractionOff ? undefined : mission.slices.find((slice) => slice.state.subtract && !slice.state.merged && slice.state.run && !slice.state.hold && slice.state.ready !== "blocked");
// Not started: no phase past spec, no attempt, no agent.
const notStarted = (slice: FactorySlice) => slice.state.phase === "spec" && slice.state.attempt === 0 && !slice.state.agent;
const heldBySubtraction = (slice: FactorySlice, mission: FactoryMission) =>
  !slice.state.subtract && notStarted(slice) && subtractionOpen(mission) !== undefined;

// Every slice that can run now, in mission then slice order: run on, not ready, every depends id a done slice of the same
// mission (an unknown id is not done), and no earlier mission open (a run: on slice that is not done).
export const runnableSlices = (factory: Factory): FactorySlice[] => {
  const runnable: FactorySlice[] = [];
  for (const mission of factory.missions) {
    const done = new Set(mission.slices.filter(isDone).map((slice) => slice.id));
    runnable.push(
      ...mission.slices.filter((slice) => !slice.state.external && slice.state.run && !slice.state.ready && slice.state.depends.every((id) => done.has(id)) && !heldBySubtraction(slice, mission)),
    );
    if (mission.slices.some((slice) => !slice.state.external && slice.state.run && !isDone(slice))) break;
  }
  return runnable;
};

// Every ship slice waiting on a human to merge its PR: ready at ci, with a pr, not yet recorded merged. The tick polls these.
export const mergeWatch = (factory: Factory): FactorySlice[] =>
  factory.missions.flatMap((mission) =>
    mission.slices.filter((slice) => slice.state.kind === "ship" && slice.state.ready === "ci" && slice.state.pr !== "" && !slice.state.merged),
  );

// Why a run: on, not ready slice can't start until the manager acts: its first depends id that is a `ready: blocked` slice,
// is not a slice of its own mission, or is idle (`run` off and not done, so nothing will ever run it); or a depends chain that
// loops back to the slice (itself included). Null otherwise: a dependency still in progress is a normal wait.
export const heldBy = (slice: FactorySlice, mission: FactoryMission): string | null => {
  if (!slice.state.run || slice.state.ready || slice.state.external) return null;
  if (heldBySubtraction(slice, mission)) return `open subtraction slice ${subtractionOpen(mission)?.id}`;
  for (const id of slice.state.depends) {
    const dependency = mission.slices.find((item) => item.id === id);
    if (!dependency) return `unknown dependency ${id}`;
    if (dependency.state.ready === "blocked") return `blocked dependency ${id}`;
  }
  const loop = dependencyLoop(slice, mission);
  if (loop) return `dependency loop ${loop.join(" -> ")}`;
  for (const id of slice.state.depends) {
    const dependency = mission.slices.find((item) => item.id === id);
    if (dependency && !dependency.state.run && !isDone(dependency)) return `idle dependency ${id}`;
  }
  return null;
};

// The depends chain from `slice` back to itself, as ids from the slice and ending on it, or null. Ids outside the mission end a chain.
const dependencyLoop = (slice: FactorySlice, mission: FactoryMission): string[] | null => {
  const walk = (current: FactorySlice, path: string[]): string[] | null => {
    for (const id of current.state.depends) {
      if (id === slice.id) return [...path, id];
      const next = mission.slices.find((item) => item.id === id);
      if (next && !path.includes(id)) {
        const found = walk(next, [...path, id]);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(slice, [slice.id]);
};
