/**
 * API types, 1:1 with the backend Pydantic schemas (Section 2.6).
 *
 * Derived from the frozen contract docs/openapi.json: `npm run gen:types` regenerates
 * openapi.gen.ts, and these aliases give the schemas short names for the app code.
 */
import type { components } from "./openapi.gen";

type Schemas = components["schemas"];

export type AnalysisResult = Schemas["AnalysisResult"];
export type AnalyzeRequest = Schemas["AnalyzeRequest"];
export type AnalystStatus = Schemas["AnalystStatus"];
export type DeviceLink = Schemas["DeviceLinkOut"];
export type Edge = Schemas["Edge"];
export type EdgeType = Schemas["EdgeType"];
export type ErrorBody = Schemas["ErrorBody"];
export type ErrorEnvelope = Schemas["ErrorEnvelope"];
export type FeedbackRequest = Schemas["FeedbackRequest"];
export type FeedbackResponse = Schemas["FeedbackResponse"];
export type FreezeRequest = Schemas["FreezeRequest"];
export type FreezeResponse = Schemas["FreezeResponse"];
export type HealthResponse = Schemas["HealthResponse"];
export type Metrics = Schemas["Metrics"];
export type AccountNode = Schemas["Node"];
export type PatternType = Schemas["PatternType"];
export type PresetInfo = Schemas["PresetInfo"];
export type RingFreeze = Schemas["RingFreezeOut"];
export type Ring = Schemas["RingOut"];
export type RiskTier = Schemas["RiskTier"];
export type Role = Schemas["Role"];
export type ShapReason = Schemas["ShapReason"];
export type SharedType = Schemas["SharedType"];
export type Summary = Schemas["Summary"];
export type ThresholdsIn = Schemas["ThresholdsIn"];
export type ThresholdsOut = Schemas["ThresholdsOut"];
export type TimeBounds = Schemas["TimeBounds"];
export type Trail = Schemas["TrailOut"];
export type TrailResponse = Schemas["TrailResponse"];
export type Verdict = Schemas["Verdict"];
export type DataQuality = Schemas["DataQuality"];
export type AccountDetail = Schemas["AccountDetail"];
export type Clearance = Schemas["ClearanceOut"];
export type RingClearance = Schemas["RingClearanceOut"];
export type SavedCase = Schemas["CaseOut"];
export type AuditEntry = Schemas["AuditEntry"];
export type LearningStatus = Schemas["LearningStatus"];
export type ModelRun = Schemas["ModelRun"];
export type LiveStart = Schemas["LiveStart"];
export type LiveTick = Schemas["LiveTick"];
export type LiveAlert = Schemas["LiveAlert"];
export type LiveTransfer = Schemas["LiveTransfer"];
export type LiveScorecard = Schemas["LiveScorecard"];
export type Neighbour = Schemas["NeighbourOut"];
export type PathsResponse = Schemas["PathsResponse"];
export type TracePath = Schemas["PathOut"];
export type PathHop = Schemas["PathHop"];
export type ComplaintTrace = Schemas["ComplaintTrace"];
export type ComplaintHolder = Schemas["ComplaintHolder"];
export type ComplaintPoint = Schemas["ComplaintPoint"];
export type TaintFlow = Schemas["TaintFlowResponse"];
export type TaintRow = Schemas["TaintRow"];
export type ModelInfo = Schemas["ModelInfo"];
export type Evaluation = Schemas["EvaluationOut"];
export type Explanation = Schemas["ExplanationOut"];
export type ShapSummary = Schemas["ShapSummary"];
export type SecondOpinion = Schemas["SecondOpinion"];
export type Integrations = Schemas["Integrations"];
export type CaseDraft = Schemas["CaseDraft"];
export type GraphQueryRequest = Schemas["GraphQueryRequest"];
export type GraphQueryResult = Schemas["GraphQueryResult"];

/** Where the current analysis came from, so an expired session can be re-run (404 recovery). */
export type AnalysisSource =
  | { kind: "preset"; presetId: string }
  | { kind: "upload"; file: File };

/** Persistable form of a source: uploads keep the (normalised) CSV text when it fits. */
export type StoredSource =
  | { kind: "preset"; presetId: string }
  | { kind: "upload"; name: string; csv: string | null };
