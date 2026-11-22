import { createHash } from "node:crypto";
import { readFeatureState, readSpecPhase, type SpecStage } from "../../specs.ts";

const REQUIREMENTS_STAGES = ["awaiting_spec_approval", "spec_approved"] as const;
const DESIGN_STAGES = ["awaiting_design_approval", "design_approved"] as const;

type PhaseSnapshot<Stage extends SpecStage, Digest extends string> = {
  sessionId: string;
  feature: string;
  stage: Stage;
  updatedAt: string;
} & Record<Digest, string>;

export type SpecRequirementsSnapshot = PhaseSnapshot<(typeof REQUIREMENTS_STAGES)[number], "requirementsDigest">;
export type SpecDesignSnapshot = PhaseSnapshot<(typeof DESIGN_STAGES)[number], "designDigest">;

type Snapshot = SpecRequirementsSnapshot | SpecDesignSnapshot;

async function readSnapshot<S extends SpecStage, K extends string>(
  root: string, feature: string, sessionId: string, phase: "spec" | "design", stages: readonly S[], digestKey: K,
): Promise<PhaseSnapshot<S, K> | null> {
  const state = await readFeatureState(root, feature, sessionId);
  const stage = stages.find((candidate) => candidate === state?.stage);
  if (!state || !stage) return null;
  const content = await readSpecPhase(root, state.feature, phase, sessionId).catch(() => null);
  if (!content?.trim()) return null;
  return {
    sessionId, feature: state.feature, stage, updatedAt: state.updatedAt,
    ...({ [digestKey]: createHash("sha256").update(content).digest("hex") } as Record<K, string>),
  };
}

export function readSpecRequirementsSnapshot(root: string, feature: string, sessionId: string): Promise<SpecRequirementsSnapshot | null> {
  return readSnapshot(root, feature, sessionId, "spec", REQUIREMENTS_STAGES, "requirementsDigest");
}

export function readSpecDesignSnapshot(root: string, feature: string, sessionId: string): Promise<SpecDesignSnapshot | null> {
  return readSnapshot(root, feature, sessionId, "design", DESIGN_STAGES, "designDigest");
}

export function isSpecRequirementsReview(stage: SpecStage | undefined): boolean {
  return REQUIREMENTS_STAGES.some((candidate) => candidate === stage);
}

export function isSpecDesignReview(stage: SpecStage | undefined): boolean {
  return DESIGN_STAGES.some((candidate) => candidate === stage);
}

export function matchesSpecSnapshot(current: Snapshot | null, expected: Snapshot): boolean {
  return !!current && current.sessionId === expected.sessionId && current.feature === expected.feature
    && current.stage === expected.stage && current.updatedAt === expected.updatedAt
    && ("requirementsDigest" in expected
      ? "requirementsDigest" in current && current.requirementsDigest === expected.requirementsDigest
      : "designDigest" in current && current.designDigest === expected.designDigest);
}
