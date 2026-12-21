import { readRecipientClaimableByAsset } from "../stellar-read.ts";
import { defaultDispatcher } from "./dispatcher.ts";
import { ClaimThresholdEvaluator } from "./claim-threshold-evaluator.ts";
import { defaultClaimThresholdStore } from "./claim-thresholds.ts";

export const defaultClaimThresholdEvaluator = new ClaimThresholdEvaluator(
  defaultClaimThresholdStore,
  defaultDispatcher,
  readRecipientClaimableByAsset,
);
