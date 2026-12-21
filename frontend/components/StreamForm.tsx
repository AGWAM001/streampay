"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  NATIVE_XLM,
  tokenContractId,
  fetchAssetMeta,
  type AssetMeta,
  type StreamArgs,
} from "@/lib/stellar";
import {
  readApprovedTemplateAction,
  readLatestTemplateVersionAction,
  readMultisigConfigAction,
  readStreamPolicyAction,
} from "@/app/actions";
import type { ApprovedTemplateView } from "@/lib/stellar-read";
import {
  durationSecondsToDaysString,
  formatDuration,
  GALLERY_COPY as galleryCopy,
  verifyInstantiateHandoff,
  type FreshApprovedTemplate,
  type TemplateInstantiateHandoff,
} from "@/lib/template-gallery";
import { isContractAddress, type MultisigView } from "@/lib/multisig";
import { ConnectedTrustlineAssistant } from "@/components/TrustlineAssistant";
import type { StreamPolicyView } from "@/lib/stream-types";
import { useLocale } from "@/lib/i18n/provider";
import { parseTokenAmount } from "@/lib/i18n/amounts";
import { describeParseFailure } from "@/lib/i18n/parse-error";
import { checkSalaryBands, isSubmitBlockedByBands, type SalaryBand } from "@/lib/stream-validation";
import { loadSalaryBands } from "@/lib/payroll/storage";
import SalaryBandWarnings, { type BandCheckRow } from "@/components/SalaryBandWarnings";
import { durationSecondsFromDays } from "@/lib/duration";
import {
  clearStreamCreationDraft,
  loadStreamCreationDraft,
  saveStreamCreationDraft,
  streamDraftStorageKey,
} from "@/lib/stream-draft";
import RecipientBookPicker from "@/components/RecipientBookPicker";
import ScreeningGateNotice from "@/components/ScreeningGateNotice";
import { useScreeningGate } from "@/lib/compliance/use-screening-gate";
import { useOptionalWallet } from "@/lib/wallet-context";
import {
  recordTemplateRecent,
  toggleFavouriteTemplate,
} from "@/lib/templates/personal-library";
import PersonalTemplateLibrary, {
  type SelectedLibraryTemplate,
} from "@/components/PersonalTemplateLibrary";
import {
  currentNetworkLabel,
  createPreset,
  deletePreset,
  duplicatePreset,
  groupPresetsByOrganisation,
  loadPresets,
  presetToFormValues,
  renamePreset,
  MAX_ORGANISATION_LABEL_LENGTH,
  MAX_PRESET_NAME_LENGTH,
  type PresetScope,
  type TemplatePreset,
} from "@/lib/templates/presets";
import {
  durationSeconds,
  mapCreationErrorToField,
  validateDeposit,
  validateRecipientAddress,
  validateStreamForm,
  validateTokenContractId,
  type FieldIssue,
  type StreamFormField,
  type ValidationOptions,
} from "@/lib/stream-validation";

/** Asset choices on the create form: native XLM, or a token contract id. */
type AssetChoice = "native" | "contract";
const DEFAULT_ARGS: StreamArgs = {
  token: "",
  recipient: "",
  deposit: "1000000000",
  days: "30",
  cancelable: true,
};
const DRAFT_SAVE_DELAY_MS = 400;

/**
 * Signer requirements of a contract address, read once per address: `null`
 * while loading or when the contract is not a multisig. `undefined` for a
 * non-contract address (nothing to explain).
 */
function useMultisig(address: string | undefined): MultisigView | null | undefined {
  const trimmed = address?.trim() ?? "";
  const isContract = isContractAddress(trimmed);
  const [view, setView] = useState<{ address: string; view: MultisigView | null } | null>(
    null
  );
  useEffect(() => {
    if (!isContract) return;
    let active = true;
    readMultisigConfigAction(trimmed).then((v) => {
      if (active) setView({ address: trimmed, view: v });
    });
    return () => {
      active = false;
    };
  }, [trimmed, isContract]);
  if (!isContract) return undefined;
  return view?.address === trimmed ? view.view : null;
}

export type TemplateHandoff = Omit<TemplateInstantiateHandoff, "url">;

export default function StreamForm({
  onCreate,
  onCreateFromTemplate,
  templateHandoff = null,
  verifyTemplate,
  submitting = false,
  sender,
  presetRequest = null,
  showTemplateLibrary = false,
  checkLatestVersion = readLatestTemplateVersionAction,
  fetchApprovedTemplate = readApprovedTemplateAction,
}: {
  onCreate: (args: StreamArgs) => Promise<void>;
  /**
   * Gallery checkout (#792): a parsed template handoff. Token, duration,
   * cancelable, and oracle use are prefilled and locked; the deposit is
   * left for the sender within the template bounds. Before signing, the
   * template is re-read and any drift blocks the submit.
   */
  templateHandoff?: TemplateHandoff | null;
  /** Signing path for a verified handoff; absent = checkout blocked. */
  onCreateFromTemplate?: (
    args: StreamArgs & { templateId: number; templateVersion: number }
  ) => Promise<void>;
  /** Fresh template re-read before signing; injectable for tests. */
  verifyTemplate?: (
    templateId: number,
    templateVersion: number
  ) => Promise<FreshApprovedTemplate | null>;
  /**
   * The connected sender address. When it is a multisig contract (`C…`), the
   * form shows how many signer approvals creating the stream will need.
   */
  sender?: string;
  /**
   * Render the in-flight (submitting) state directly instead of only reaching it
   * by interaction. The internal `busy` flag is seeded from this prop, so the
   * disabled/pending UI is reachable from props — which a static visual capture
   * and unit tests depend on. Normal callers omit it and drive `busy` via submit.
   */
  submitting?: boolean;
  /**
   * Employer onboarding preset (issue #903): prefills duration/cancelable
   * with editable values and moves focus to the recipient field. A preset
   * never submits and never touches recipient, token, or amount. The
   * nonce lets the same preset be applied again.
   */
  presetRequest?: { nonce: number; days: string; cancelable: boolean } | null;
  /** Show the personal template library panel above the creation form. */
  showTemplateLibrary?: boolean;
  /** Optional injectable template readers for testing. */
  checkLatestVersion?: (templateId: number) => Promise<number | null>;
  fetchApprovedTemplate?: (
    templateId: number,
    version: number
  ) => Promise<ApprovedTemplateView | null>;
}) {
  const locked = templateHandoff !== null;
  const lockedDays = templateHandoff
    ? durationSecondsToDaysString(templateHandoff.prefill.durationSeconds)
    : null;
  const [asset, setAsset] = useState<AssetChoice>(locked ? "contract" : "native");
  const [contractMeta, setContractMeta] = useState<AssetMeta | null>(null);
  const [args, setArgs] = useState<StreamArgs>({
    token: templateHandoff?.prefill.token ?? "",
    recipient: "",
    // The template carries no default deposit: the sender chooses within
    // [minDeposit, maxDeposit], so checkout starts empty, not prefilled.
    deposit: locked ? "" : "1000000000",
    days: locked ? (lockedDays ?? "") : "30",
    cancelable: templateHandoff?.prefill.cancelable ?? true,
  });
  const [busy, setBusy] = useState(submitting);
  const recipientRef = useRef<HTMLInputElement>(null);
  const appliedPresetNonce = useRef<number | null>(null);

  useEffect(() => {
    if (!presetRequest || appliedPresetNonce.current === presetRequest.nonce) return;
    appliedPresetNonce.current = presetRequest.nonce;
    setArgs((prev) => ({
      ...prev,
      days: presetRequest.days,
      cancelable: presetRequest.cancelable,
    }));
    recipientRef.current?.focus();
  }, [presetRequest]);
  const [policy, setPolicy] = useState<StreamPolicyView | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [bands, setBands] = useState<SalaryBand[]>([]);
  const [bandRole, setBandRole] = useState("");
  const [bandAck, setBandAck] = useState(false);
  const [bandError, setBandError] = useState<string | null>(null);
  // Per-field messages, shown at the field (and announced via role="alert").
  // Empty until a field is blurred or submit is attempted, so the resting
  // render is unchanged. `formError` is only for rejections no field can fix.
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<StreamFormField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  const [readySender, setReadySender] = useState<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressAutosave = useRef(false);
  const [activeTemplate, setActiveTemplate] = useState<{
    templateId: number;
    version: number;
    token: string;
  } | null>(null);

  const wallet = useOptionalWallet();
  const effectiveAddress = sender ?? wallet?.address ?? null;
  const effectiveNetwork = wallet?.network ?? null;
  const [useOracle, setUseOracle] = useState(false);
  const [assetUnverified, setAssetUnverified] = useState(false);

  // Local template parameter presets (#859), scoped to wallet + network.
  const presetScope: PresetScope | null = useMemo(
    () => (sender ? { wallet: sender, network: currentNetworkLabel() } : null),
    [sender]
  );
  const [presets, setPresets] = useState<TemplatePreset[]>([]);
  const [presetOrgFilter, setPresetOrgFilter] = useState("");
  const [presetName, setPresetName] = useState("");
  const [presetOrg, setPresetOrg] = useState("");
  const [presetMessage, setPresetMessage] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  useEffect(() => {
    // Re-scope presets when the connected wallet/network changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPresets(presetScope ? loadPresets(presetScope) : []);
  }, [presetScope]);

  const { t, locale, formatToken } = useLocale();

  useEffect(() => {
    // Synchronizing form state from localStorage (an external system) when
    // the connected sender changes, like the presets load above.
    if (saveTimer.current) clearTimeout(saveTimer.current);
    suppressAutosave.current = true;
    // A locked template checkout owns asset/args: a saved draft (or the
    // defaults) must never overwrite the approved template fields.
    if (!locked) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setArgs(DEFAULT_ARGS);
      setAsset("native");
    }
    setDraftRestored(false);
    setDraftDirty(false);

    if (!sender) {
      setReadySender("");
      return;
    }

    const draft = locked ? null : loadStreamCreationDraft(sender);
    if (draft) {
      setAsset(draft.asset);
      setArgs(draft.args);
      setDraftRestored(true);
    }
    suppressAutosave.current = false;
    setReadySender(sender);
  }, [sender, locked]);

  useEffect(() => {
    // Never autosave a locked template checkout over the sender's draft.
    if (locked || !sender || readySender !== sender || !draftDirty || suppressAutosave.current) {
      return;
    }
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveStreamCreationDraft(sender, asset, args);
      saveTimer.current = null;
    }, DRAFT_SAVE_DELAY_MS);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = null;
    };
  }, [locked, sender, readySender, draftDirty, asset, args]);

  useEffect(() => {
    if (locked || !sender || readySender !== sender) return;
    const key = streamDraftStorageKey(sender);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key) return;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = null;
      if (event.newValue === null) {
        suppressAutosave.current = true;
        setArgs(DEFAULT_ARGS);
        setAsset("native");
        setDraftRestored(false);
        setDraftDirty(false);
        return;
      }
      const draft = loadStreamCreationDraft(sender);
      if (!draft) {
        suppressAutosave.current = true;
        setDraftRestored(false);
        setDraftDirty(false);
        return;
      }
      suppressAutosave.current = false;
      setAsset(draft.asset);
      setArgs(draft.args);
      setDraftRestored(true);
      setDraftDirty(false);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [locked, sender, readySender]);

  // Multisig detection (issue #50): explain signer requirements for a
  // contract sender or recipient. The streaming contract itself treats them
  // like any other address.
  const senderMultisig = useMultisig(sender);
  const recipientMultisig = useMultisig(args.recipient);

  // Optional operator screening hook (#804): disabled unless the operator
  // configured a proxy; outcome gates this UI only, never the contract.
  const screening = useScreeningGate({
    address: args.recipient,
    context: "create",
  });

  // The deposit field is locale-aware text, not `type="number"`: an HTML number
  // input means a German keyboard's comma can never be typed, and a field that
  // accepts it would then silently disagree with what is shown. `args.deposit`
  // holds the *typed* text; the canonical integer is derived, never edited.
  const depositParse = useMemo(
    // Smallest-unit field: 0 decimals, so any fraction must be rejected rather
    // than rounded into a different on-chain amount.
    () => parseTokenAmount(args.deposit, locale, { decimals: 0, allowNegative: false }),
    [args.deposit, locale]
  );
  const depositVal = depositParse.ok ? depositParse.value : 0n;

  // Derived asset metadata: native XLM is always known; contract assets update asynchronously
  const assetMeta: AssetMeta =
    asset === "native"
      ? { code: "XLM", decimals: 7 }
      : contractMeta ?? { code: "TOKEN", decimals: 7 };

  // Salary bands are optional local guardrails; empty list means no band UI.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setBands(loadSalaryBands());
  }, []);

  const roleOptions = useMemo(() => {
    const seen = new Set<string>();
    const roles: string[] = [];
    for (const band of bands) {
      if (band.asset.trim().toUpperCase() !== assetMeta.code.toUpperCase()) continue;
      if (!seen.has(band.role)) {
        seen.add(band.role);
        roles.push(band.role);
      }
    }
    return roles;
  }, [bands, assetMeta.code]);
  const activeBandRole = roleOptions.includes(bandRole)
    ? bandRole
    : (roleOptions[0] ?? "");

  const durationDays = parseFloat(args.days || "0");
  const streamDurationSeconds = Number.isFinite(durationDays)
    ? Math.floor(durationDays * 86400)
    : 0;

  const bandChecks = useMemo<BandCheckRow[]>(() => {
    if (
      bands.length === 0 ||
      !depositParse.ok ||
      depositVal <= 0n ||
      streamDurationSeconds <= 0
    ) {
      return [];
    }
    const ratePerSecond = depositVal / BigInt(streamDurationSeconds);
    return [
      {
        check: checkSalaryBands({
          asset: assetMeta.code,
          decimals: assetMeta.decimals,
          ratePerSecond,
          role: activeBandRole || undefined,
          bands,
        }),
      },
    ];
  }, [
    bands,
    depositParse.ok,
    depositVal,
    streamDurationSeconds,
    assetMeta.code,
    assetMeta.decimals,
    activeBandRole,
  ]);

  // Load asset meta for contract token choices. When the contract cannot be
  // resolved, the preset still applies and the asset is shown as unverified.
  useEffect(() => {
    let active = true;
    if (asset === "contract") {
      const token = args.token.trim();
      if (token) {
        fetchAssetMeta(token)
          .then((meta) => {
            if (!active) return;
            setContractMeta(meta);
            setAssetUnverified(meta.code === "TOKEN" || meta.code.includes("…"));
          })
          .catch(() => {
            if (!active) return;
            setContractMeta(null);
            setAssetUnverified(true);
          });
      }
    }
    return () => {
      active = false;
    };
  }, [asset, args.token]);

  // Load policy for selected asset
  useEffect(() => {
    let active = true;
    const token = asset === "native" ? tokenContractId(NATIVE_XLM) : args.token.trim();
    if (token) {
      readStreamPolicyAction(token).then((p) => {
        if (active) setPolicy(p);
      });
    } else {
      readStreamPolicyAction().then((p) => {
        if (active) setPolicy(p);
      });
    }
    return () => {
      active = false;
    };
  }, [asset, args.token]);

  // Stable IDs for ARIA associations (WCAG 1.3.1 / 4.1.2)
  const formId = useId();
  const presetFilterId = `${formId}-preset-filter`;
  const presetPickerId = `${formId}-preset-picker`;
  const presetNameId = `${formId}-preset-name`;
  const presetOrgId = `${formId}-preset-org`;
  const oracleId = `${formId}-oracle`;
  const assetId = `${formId}-asset`;
  const tokenId = `${formId}-token`;
  const tokenHintId = `${formId}-token-hint`;
  const tokenErrorId = `${formId}-token-error`;
  const recipientId = `${formId}-recipient`;
  const recipientHintId = `${formId}-recipient-hint`;
  const recipientErrorId = `${formId}-recipient-error`;
  const depositId = `${formId}-deposit`;
  const depositHintId = `${formId}-deposit-hint`;
  const depositErrorId = `${formId}-deposit-error`;
  const daysId = `${formId}-days`;
  const daysErrorId = `${formId}-days-error`;
  const cancelableId = `${formId}-cancelable`;
  const formDescId = `${formId}-desc`;

  const validationOptions = (policyView: StreamPolicyView | null): ValidationOptions => ({
    locale,
    t,
    policy: policyView,
    decimals: assetMeta.decimals,
    formatToken,
  });

  // The issue for one field, against explicit values (so a change handler can
  // re-validate the field it just edited before state has settled).
  const issueForField = (
    field: StreamFormField,
    values: StreamArgs,
    assetChoice: AssetChoice,
    policyView: StreamPolicyView | null
  ): FieldIssue | null => {
    const options = validationOptions(policyView);
    if (field === "token") {
      if (assetChoice !== "contract") return null;
      const message = validateTokenContractId(values.token, t);
      return message ? { field, message } : null;
    }
    if (field === "recipient") {
      const message = validateRecipientAddress(values.recipient, t);
      return message ? { field, message } : null;
    }
    if (field === "deposit") {
      let seconds: bigint | null = null;
      try {
        seconds = durationSecondsFromDays(values.days);
      } catch {
        // Duration has its own field error; deposit checks that need it wait.
      }
      return validateDeposit(values.deposit, seconds, options);
    }
    return durationSeconds(values.days, policyView, t).issue;
  };

  const setFieldError = (field: StreamFormField, issue: FieldIssue | null) => {
    setFieldErrors((prev) => {
      if (!issue && !prev[field]) return prev;
      const next = { ...prev };
      if (issue) next[field] = issue.message;
      else delete next[field];
      return next;
    });
  };

  const fieldForKey = (k: keyof StreamArgs): StreamFormField | null => {
    if (k === "token" || k === "recipient" || k === "deposit") return k;
    if (k === "days") return "duration";
    return null;
  };

  const set =
    (k: keyof StreamArgs) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      setPolicyError(null);
      setBandError(null);
      setBandAck(false);
      const next: StreamArgs = {
        ...args,
        [k]:
          k === "cancelable"
            ? (e.target as HTMLSelectElement).value === "yes"
            : e.target.value,
      };
      suppressAutosave.current = false;
      setDraftDirty(true);
      setArgs(next);
      setFormError(null);
      if (k === "token") {
        setContractMeta(null);
        setAssetUnverified(false);
      }
      // A field already showing an error re-validates as it is fixed; a
      // clean field stays silent while typing so nothing flashes mid-word.
      const field = fieldForKey(k);
      if (field && fieldErrors[field]) {
        setFieldError(field, issueForField(field, next, asset, policy));
      }
    };

  const presetGroups = useMemo(() => groupPresetsByOrganisation(presets), [presets]);
  const visiblePresetGroups = presetOrgFilter
    ? presetGroups.filter((g) => g.organisation === presetOrgFilter)
    : presetGroups;

  const applyPreset = (preset: TemplatePreset) => {
    const applied = presetToFormValues(preset);
    const nextArgs: StreamArgs = {
      ...args,
      token: applied.asset === "native" ? "" : applied.token,
      deposit: applied.deposit,
      days: applied.days,
      cancelable: applied.cancelable,
    };
    setAsset(applied.asset);
    setContractMeta(null);
    setAssetUnverified(false);
    setArgs(nextArgs);
    setUseOracle(applied.useOracle);
    setFormError(null);
    // Run the existing validation immediately so a preset outside the current
    // policy/template bounds shows the normal field errors. Never auto-submit.
    const issues = validateStreamForm(
      {
        asset: applied.asset,
        token: applied.asset === "contract" ? applied.token : "native",
        recipient: args.recipient,
        deposit: applied.deposit,
        days: applied.days,
      },
      validationOptions(policy)
    );
    setFieldErrors((prev) => {
      const next = { ...prev };
      for (const field of ["token", "deposit", "duration"] as const) delete next[field];
      for (const issue of issues) {
        if (issue.field === "token" || issue.field === "deposit" || issue.field === "duration") {
          next[issue.field] = issue.message;
        }
      }
      return next;
    });
    setPresetError(null);
    setPresetMessage(`Applied preset "${preset.name}".`);
  };

  const savePresetFromForm = () => {
    if (!presetScope) return;
    let durationSecondsValue: bigint;
    try {
      durationSecondsValue = durationSecondsFromDays(args.days);
    } catch {
      setPresetMessage(null);
      setPresetError("Enter a valid duration before saving a preset.");
      return;
    }
    const depositText = depositParse.ok ? depositParse.value.toString() : args.deposit.trim();
    const result = createPreset(presetScope, {
      name: presetName,
      organisation: presetOrg,
      token: asset === "native" ? NATIVE_XLM : args.token.trim(),
      duration: durationSecondsValue.toString(),
      cancelable: args.cancelable,
      useOracle,
      minDeposit: depositText,
      maxDeposit: depositText,
    });
    setPresets(result.presets);
    if (!result.ok) {
      setPresetMessage(null);
      setPresetError(result.error.message);
      return;
    }
    setPresetError(null);
    setPresetMessage(`Saved preset "${result.preset.name}".`);
    setPresetName("");
  };

  const handleRenamePreset = (id: string) => {
    if (!presetScope) return;
    const result = renamePreset(presetScope, id, renameValue);
    setPresets(result.presets);
    if (!result.ok) {
      setPresetMessage(null);
      setPresetError(result.error.message);
      return;
    }
    setRenamingId(null);
    setRenameValue("");
    setPresetError(null);
    setPresetMessage(`Renamed preset to "${result.preset.name}".`);
  };

  const handleDuplicatePreset = (id: string) => {
    if (!presetScope) return;
    const result = duplicatePreset(presetScope, id);
    setPresets(result.presets);
    if (!result.ok) {
      setPresetMessage(null);
      setPresetError(result.error.message);
      return;
    }
    setPresetError(null);
    setPresetMessage(`Duplicated preset as "${result.preset.name}".`);
  };

  const handleDeletePreset = (id: string) => {
    if (!presetScope) return;
    const result = deletePreset(presetScope, id);
    setPresets(result.presets);
    if (!result.ok) {
      setPresetMessage(null);
      setPresetError(result.error?.message ?? "Preset not found.");
      return;
    }
    if (renamingId === id) setRenamingId(null);
    setPresetError(null);
    setPresetMessage("Preset deleted.");
  };

  const presetErrorGuard = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") event.preventDefault();
  };
  // Picking an address-book entry only fills the field: the same validation,
  // multisig hints and submit confirmation apply as when it is typed.
  const selectRecipient = (recipient: string) => {
    const next: StreamArgs = { ...args, recipient };
    suppressAutosave.current = false;
    setDraftDirty(true);
    setArgs(next);
    setFormError(null);
    if (fieldErrors.recipient) {
      setFieldError("recipient", issueForField("recipient", next, asset, policy));
    }
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPolicyError(null);
    setBandError(null);
    if (!screening.decision.canProceed) return;

    if (!depositParse.ok) {
      const invalidFields = validateStreamForm(
        { asset, token: args.token, recipient: args.recipient, deposit: args.deposit, days: args.days },
        validationOptions(policy)
      );
      setFieldErrors({
        ...Object.fromEntries(invalidFields.map((issue) => [issue.field, issue.message])),
        deposit: describeParseFailure(t, depositParse.reason, {
          input: args.deposit,
          locale,
          decimals: 0,
        }),
      });
      setPolicyError(null);
      setFormError(null);
      return;
    }
    setPolicyError(null);
    setFormError(null);

    const issues = validateStreamForm(
      { asset, token: args.token, recipient: args.recipient, deposit: args.deposit, days: args.days },
      validationOptions(policy)
    );
    if (issues.length > 0) {
      setFieldErrors(
        Object.fromEntries(issues.map((issue) => [issue.field, issue.message]))
      );
      return;
    }

    // validateStreamForm already rejected an unparseable deposit; this only
    // narrows the type for the submit below.
    if (!depositParse.ok) return;

    if (templateHandoff) {
      const { minDeposit, maxDeposit } = templateHandoff.prefill;
      if (
        depositParse.value < BigInt(minDeposit) ||
        depositParse.value > BigInt(maxDeposit)
      ) {
        setFieldErrors((prev) => ({
          ...prev,
          deposit: galleryCopy.checkoutDepositOutOfBounds(minDeposit, maxDeposit),
        }));
        return;
      }
      if (lockedDays === null) {
        setFormError(galleryCopy.checkoutDurationTooLong);
        return;
      }
      if (!onCreateFromTemplate) {
        setFormError(galleryCopy.checkoutUnavailable);
        return;
      }
    }
    if (isSubmitBlockedByBands(bandChecks.map((row) => row.check), bandAck)) {
      setBandError("Acknowledge the salary-band warning to continue.");
      return;
    }

    setBusy(true);
    try {
      if (activeTemplate && effectiveAddress) {
        recordTemplateRecent(effectiveAddress, activeTemplate, effectiveNetwork);
      }
      if (templateHandoff && onCreateFromTemplate) {
        // Params are untrusted: re-read the pinned template immediately
        // before signing and block on any drift, a missing/deprecated
        // template, or a deposit outside the fresh bounds. A failed read
        // fails closed (null), never falls back to the link's copy.
        const readTemplate = verifyTemplate ?? readApprovedTemplateAction;
        const fresh = await readTemplate(
          templateHandoff.lineage.templateId,
          templateHandoff.lineage.templateVersion
        ).catch(() => null);
        const blockers = verifyInstantiateHandoff(
          templateHandoff,
          fresh,
          depositParse.value
        );
        if (blockers.length > 0) {
          setFormError(blockers.join(" "));
          return;
        }
        await onCreateFromTemplate({
          ...args,
          deposit: depositParse.value.toString(),
          // Locked values come from the verified handoff, not form state.
          token: templateHandoff.prefill.token,
          days: lockedDays ?? args.days,
          cancelable: templateHandoff.prefill.cancelable,
          templateId: templateHandoff.lineage.templateId,
          templateVersion: templateHandoff.lineage.templateVersion,
        });
        return;
      }
      // Native XLM streams through its Stellar Asset Contract; the contract
      // only ever sees a token contract id either way. The deposit is sent as
      // the parsed integer, so what is signed is what was meant.
      await onCreate({
        ...args,
        deposit: depositParse.value.toString(),
        token: asset === "native" ? NATIVE_XLM : args.token.trim(),
      });
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = null;
      if (sender) clearStreamCreationDraft(sender);
      setDraftRestored(false);
      setDraftDirty(false);
    } catch (err) {
      // A rejection after submit maps back to the field that can fix it; only
      // rejections no field can fix stay form-level.
      let durationSecondsValue = 0n;
      try {
        durationSecondsValue = durationSecondsFromDays(args.days);
      } catch {
        // Unreachable: submit already validated the duration.
      }
      const mapped = mapCreationErrorToField(err, t, {
        kind: "single",
        deposit: depositParse.value,
        durationSeconds: durationSecondsValue,
        policy,
        decimals: assetMeta.decimals,
        formatToken,
      });
      if (mapped.field) {
        setFieldErrors((prev) => ({ ...prev, [mapped.field as StreamFormField]: mapped.message }));
      } else {
        setFormError(mapped.message);
      }
    } finally {
      setBusy(false);
    }
  }

  const changeAsset = (value: string) => {
    suppressAutosave.current = false;
    setDraftDirty(true);
    setAsset(value as AssetChoice);
  };

  const discardDraft = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    if (sender) clearStreamCreationDraft(sender);
    suppressAutosave.current = true;
    setDraftRestored(false);
    setDraftDirty(false);
    setArgs(DEFAULT_ARGS);
    setAsset("native");
    setFieldErrors({});
    setFormError(null);
  };

  function handleSelectTemplate(selection: SelectedLibraryTemplate) {
    setActiveTemplate({
      templateId: selection.templateId,
      version: selection.version,
      token: selection.token,
    });
    const isNative =
      selection.token === NATIVE_XLM || selection.token === tokenContractId(NATIVE_XLM);
    setAsset(isNative ? "native" : "contract");
    setArgs((prev) => {
      const next: StreamArgs = {
        ...prev,
        token: isNative ? "" : selection.token,
      };
      if (selection.approved) {
        const exactDays = Number(selection.approved.durationSeconds) / 86400;
        if (Number.isFinite(exactDays) && exactDays > 0) {
          next.days = String(exactDays);
        }
        next.cancelable = selection.approved.cancelable;
        // `args.deposit` is in smallest token units (decimals: 0), matching `minDeposit`
        next.deposit = selection.approved.minDeposit;
      }
      return next;
    });
    setFormError(null);
  }

  // Support deep-linking from `/settings` (`/?templateId=...&version=...`)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const idParam = params.get("templateId");
    const verParam = params.get("version");
    if (!idParam || !verParam) return;
    const templateId = Number(idParam);
    const version = Number(verParam);
    if (!Number.isInteger(templateId) || templateId < 0 || !Number.isInteger(version) || version < 1) {
      return;
    }
    let active = true;
    void fetchApprovedTemplate(templateId, version).then((approved) => {
      if (!active || !approved) return;
      if (effectiveAddress) {
        recordTemplateRecent(
          effectiveAddress,
          { templateId: approved.id, version: approved.version, token: approved.token },
          effectiveNetwork
        );
      }
      handleSelectTemplate({
        templateId: approved.id,
        version: approved.version,
        token: approved.token,
        approved,
      });
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchApprovedTemplate]);

  return (
    <>
      {showTemplateLibrary ? (
        <PersonalTemplateLibrary
          address={effectiveAddress}
          network={effectiveNetwork}
          onSelectTemplate={handleSelectTemplate}
          checkLatestVersion={checkLatestVersion}
          fetchApprovedTemplate={fetchApprovedTemplate}
        />
      ) : null}
      <form
        className="card"
        onSubmit={submit}
        aria-labelledby={`${formId}-heading`}
        aria-describedby={formDescId}
        noValidate
      >
        {activeTemplate ? (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <h2 id={`${formId}-heading`} style={{ margin: 0 }}>{t("form.heading")}</h2>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span className="badge-pill" style={{ background: "var(--surface-subtle)", color: "var(--text)" }}>
                {/* // i18n-ignore: personal template library UI labels */}
                Template #{activeTemplate.templateId} v{activeTemplate.version}
              </span>
              {effectiveAddress ? (
                <button
                  type="button"
                  className="page-btn"
                  style={{ margin: 0, padding: "2px 8px", fontSize: 12 }}
                  onClick={() =>
                    toggleFavouriteTemplate(effectiveAddress, activeTemplate, effectiveNetwork)
                  }
                >
                  {/* // i18n-ignore: personal template library UI labels */}
                  ★ Pin / Unpin
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <h2 id={`${formId}-heading`}>{t("form.heading")}</h2>
        )}
        {draftRestored && (
          <p className="muted" role="status">
            {t("form.draftRestored")}{" "}
            <button type="button" onClick={discardDraft} disabled={busy}>
              {t("form.discardDraft")}
            </button>
          </p>
        )}

      {/* Invisible form-level description for SR context */}
      <p id={formDescId} className="sr-only">
        {t("form.srDescription")}
      </p>

      {/* Local template parameter presets (#859): only shown for a connected
          wallet. Organisation labels are local-only, never shared. */}
      {presetScope && (
        <div className="card" aria-label={t("presets.title")} style={{ marginBottom: "1rem" }}>
          <h3>{t("presets.title")}</h3>
          <p className="muted" style={{ fontSize: "0.85rem" }}>
            {t("presets.description")}
          </p>

          {presetGroups.length > 0 ? (
            <div className="row">
              <div>
                <label htmlFor={presetFilterId}>{t("presets.organisation")}</label>
                <select
                  id={presetFilterId}
                  value={presetOrgFilter}
                  onChange={(e) => setPresetOrgFilter(e.target.value)}
                  disabled={busy}
                >
                  <option value="">{t("presets.allOrganisations")}</option>
                  {presetGroups.map((group) => (
                    <option key={group.organisation} value={group.organisation}>
                      {group.organisation}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor={presetPickerId}>{t("presets.applyPreset")}</label>
                <select
                  id={presetPickerId}
                  value=""
                  onChange={(e) => {
                    const chosen = presets.find((p) => p.id === e.target.value);
                    if (chosen) applyPreset(chosen);
                  }}
                  disabled={busy}
                >
                  <option value="">{t("presets.choose")}</option>
                  {visiblePresetGroups.map((group) => (
                    <optgroup key={group.organisation} label={group.organisation}>
                      {group.presets.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
            </div>
          ) : (
            <p className="muted">{t("presets.empty")}</p>
          )}

          {visiblePresetGroups.length > 0 && (
            <ul style={{ listStyle: "none", padding: 0, margin: "0.75rem 0" }}>
              {visiblePresetGroups.map((group) => (
                <li key={group.organisation}>
                  <strong>{group.organisation}</strong>
                  <ul style={{ listStyle: "none", paddingLeft: "0.75rem" }}>
                    {group.presets.map((preset) => (
                      <li key={preset.id} style={{ margin: "0.35rem 0" }}>
                        {renamingId === preset.id ? (
                          <span>
                            <input
                              type="text"
                              aria-label={`${t("presets.rename")} ${preset.name}`}
                              value={renameValue}
                              maxLength={MAX_PRESET_NAME_LENGTH}
                              onChange={(e) => setRenameValue(e.target.value)}
                              onKeyDown={presetErrorGuard}
                              disabled={busy}
                            />
                            <button type="button" onClick={() => handleRenamePreset(preset.id)} disabled={busy}>
                              {t("presets.saveName")}
                            </button>
                            <button type="button" onClick={() => setRenamingId(null)} disabled={busy}>
                              {t("presets.cancel")}
                            </button>
                          </span>
                        ) : (
                          <span>
                            <span>{preset.name}</span>{" "}
                            <button
                              type="button"
                              onClick={() =>
                                applyPreset(preset)
                              }
                              disabled={busy}
                            >
                              {t("presets.apply")}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRenamingId(preset.id);
                                setRenameValue(preset.name);
                              }}
                              disabled={busy}
                            >
                              {t("presets.rename")}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDuplicatePreset(preset.id)}
                              disabled={busy}
                            >
                              {t("presets.duplicate")}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeletePreset(preset.id)}
                              disabled={busy}
                            >
                              {t("presets.delete")}
                            </button>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}

          <div className="row">
                        <div>
              <label htmlFor={presetNameId}>{t("presets.name")}</label>
              <input
                id={presetNameId}
                type="text"
                value={presetName}
                maxLength={MAX_PRESET_NAME_LENGTH}
                placeholder={t("presets.namePlaceholder")}
                onChange={(e) => setPresetName(e.target.value)}
                onKeyDown={presetErrorGuard}
                disabled={busy}
              />
            </div>
            <div>
              <label htmlFor={presetOrgId}>{t("presets.organisationLabel")}</label>
              <input
                id={presetOrgId}
                type="text"
                value={presetOrg}
                maxLength={MAX_ORGANISATION_LABEL_LENGTH}
                placeholder={t("presets.organisationPlaceholder")}
                onChange={(e) => setPresetOrg(e.target.value)}
                onKeyDown={presetErrorGuard}
                disabled={busy}
              />
            </div>
            <div>
              <button type="button" onClick={savePresetFromForm} disabled={busy}>
                {t("presets.save")}
              </button>
            </div>
          </div>

          {presetError && (
            <div role="alert" className="err">
              {presetError}
            </div>
          )}
          {presetMessage && (
            <div role="status" className="muted">
              {presetMessage}
            </div>
          )}
        </div>
      )}
      {templateHandoff && (
        <section
          aria-label={galleryCopy.checkoutHeading(
            templateHandoff.lineage.templateId,
            templateHandoff.lineage.templateVersion
          )}
          style={{ marginBottom: "1rem" }}
        >
          <p style={{ fontWeight: 600, margin: "0 0 0.25rem" }}>
            {galleryCopy.checkoutHeading(
              templateHandoff.lineage.templateId,
              templateHandoff.lineage.templateVersion
            )}
          </p>
          <p className="muted" style={{ margin: "0 0 0.25rem" }}>
            {galleryCopy.checkoutLockedNote}
          </p>
          <p className="muted" style={{ margin: 0 }}>
            {`${galleryCopy.fieldDuration}: ${formatDuration(templateHandoff.prefill.durationSeconds)} · ${galleryCopy.fieldOracle}: ${templateHandoff.prefill.useOracle ? galleryCopy.yes : galleryCopy.no} · ${galleryCopy.checkoutDepositBounds(templateHandoff.prefill.minDeposit, templateHandoff.prefill.maxDeposit)}`}
          </p>
          {lockedDays === null && (
            <p role="alert" className="err">
              {galleryCopy.checkoutDurationTooLong}
            </p>
          )}
        </section>
      )}

      <div className="row">
        <div>
          <label htmlFor={assetId}>
            {t("form.asset")} <span aria-hidden="true">*</span>
            <span className="sr-only">({t("form.required")})</span>
          </label>
          <select
            id={assetId}
            value={asset}
            onChange={(e) => {
              setAsset(e.target.value as AssetChoice);
              setBandAck(false);
              setBandError(null);
              setContractMeta(null);
              setAssetUnverified(false);
            }}
            disabled={busy || locked}
            required
          >
            <option value="native">{t("form.assetNative")}</option>
            <option value="contract">{t("form.assetContract")}</option>
          </select>
        </div>

        {asset === "contract" && (
          <div>
            <label htmlFor={tokenId}>
              {t("form.tokenLabel")} <span aria-hidden="true">*</span>
              <span className="sr-only">({t("form.required")})</span>
            </label>
            <input
              id={tokenId}
              type="text"
              required
              placeholder={t("form.tokenPlaceholder")}
              value={args.token}
              onChange={set("token")}
              onBlur={() => setFieldError("token", issueForField("token", args, asset, policy))}
              aria-describedby={`${tokenHintId} ${tokenErrorId}`}
              aria-invalid={fieldErrors.token ? true : undefined}
              autoComplete="off"
              disabled={busy || locked}
            />
            <span id={tokenHintId} className="sr-only">
              {t("form.tokenHint")}
            </span>
            {/* Always present so `aria-describedby` never points at a missing id.
                The alert role is only set while a message is shown: an empty
                alert still matches a bare `getByRole("alert")` query. */}
            <span id={tokenErrorId} className="err" role={fieldErrors.token ? "alert" : undefined}>
              {fieldErrors.token ?? ""}
            </span>
            {sender && !isContractAddress(sender) && isContractAddress(args.token.trim()) && (
              <ConnectedTrustlineAssistant
                key={args.token.trim()}
                token={args.token.trim()}
                actionLabel="create the stream"
              />
            )}
          </div>
        )}

        <div>
          <label htmlFor={recipientId}>
            {t("form.recipientLabel")} <span aria-hidden="true">*</span>
            <span className="sr-only">({t("form.required")})</span>
          </label>
          <input
            ref={recipientRef}
            data-stream-recipient
            id={recipientId}
            type="text"
            required
            // i18n-ignore: salary-band guardrail UI
            placeholder="G… / C…"
            value={args.recipient}
            onChange={set("recipient")}
            onBlur={() =>
              setFieldError("recipient", issueForField("recipient", args, asset, policy))
            }
            aria-describedby={`${recipientHintId} ${recipientErrorId}`}
            aria-invalid={fieldErrors.recipient ? true : undefined}
            autoComplete="off"
            disabled={busy}
          />
          <span id={recipientHintId} className="sr-only">
            {t("form.recipientHint")}
          </span>
          {/* Always present so `aria-describedby` never points at a missing id.
              The alert role is only set while a message is shown: an empty
              alert still matches a bare `getByRole("alert")` query. */}
          <span
            id={recipientErrorId}
            className="err"
            role={fieldErrors.recipient ? "alert" : undefined}
          >
            {fieldErrors.recipient ?? ""}
          </span>
          {recipientMultisig !== undefined && (
            <p className="muted" role="status" data-testid="multisig-recipient">
              {recipientMultisig
                ? t("form.multisigRecipient", {
                    threshold: recipientMultisig.threshold,
                    signers: recipientMultisig.signers,
                  })
                : t("form.contractRecipient")}
            </p>
          )}
          <ScreeningGateNotice config={screening.config} state={screening.state} />
        </div>
      </div>

      <RecipientBookPicker
        sender={sender}
        currentAddress={args.recipient}
        onSelect={selectRecipient}
      />

      {senderMultisig && (
        <p className="muted" role="status" data-testid="multisig-sender">
          {t("form.multisigSender", {
            threshold: senderMultisig.threshold,
            signers: senderMultisig.signers,
          })}
          {senderMultisig.cancelThreshold !== null && (
            <> {t("form.multisigCancel", { count: senderMultisig.cancelThreshold })}</>
          )}
        </p>
      )}

      {asset === "native" && (
        <p className="muted mono" style={{ wordBreak: "break-all" }}>
          {t("form.nativeContractNote", { contractId: tokenContractId(NATIVE_XLM) })}
        </p>
      )}

      {asset === "contract" && assetUnverified && (
        <p className="muted" role="status">
          {t("presets.unverifiedAsset")}
        </p>
      )}

      <div className="row">
        <div>
          <label htmlFor={depositId}>
            {t("form.depositLabel")} <span aria-hidden="true">*</span>
            <span className="sr-only">({t("form.required")})</span>
          </label>
          <input
            id={depositId}
            type="text"
            inputMode="numeric"
            required
            value={args.deposit}
            onChange={set("deposit")}
            onBlur={() =>
              setFieldError("deposit", issueForField("deposit", args, asset, policy))
            }
            aria-describedby={`${depositHintId} ${depositErrorId}`}
            aria-invalid={fieldErrors.deposit ? true : undefined}
            disabled={busy}
          />
          <span id={depositHintId} className="sr-only">
            {t("form.depositHint")}
          </span>
          {/* Always present so `aria-describedby` never points at a missing id.
              The alert role is only set while a message is shown: an empty
              alert still matches a bare `getByRole("alert")` query. */}
          <span
            id={depositErrorId}
            className="err"
            role={fieldErrors.deposit ? "alert" : undefined}
          >
            {fieldErrors.deposit ?? ""}
          </span>
        </div>

        <div>
          <label htmlFor={daysId}>
            {t("form.durationLabel")} <span aria-hidden="true">*</span>
            <span className="sr-only">({t("form.required")})</span>
          </label>
          <input
            id={daysId}
            type="number"
            min="0.001"
            step="any"
            required
            value={args.days}
            onChange={set("days")}
            onBlur={() =>
              setFieldError("duration", issueForField("duration", args, asset, policy))
            }
            aria-describedby={daysErrorId}
            aria-invalid={fieldErrors.duration ? true : undefined}
            disabled={busy || locked}
          />
          {/* Always present so `aria-describedby` never points at a missing id.
              The alert role is only set while a message is shown: an empty
              alert still matches a bare `getByRole("alert")` query. */}
          <span
            id={daysErrorId}
            className="err"
            role={fieldErrors.duration ? "alert" : undefined}
          >
            {fieldErrors.duration ?? ""}
          </span>
        </div>

        <div>
          <label htmlFor={cancelableId}>{t("form.cancelableLabel")}</label>
          <select
            id={cancelableId}
            value={args.cancelable ? "yes" : "no"}
            onChange={set("cancelable")}
            disabled={busy || locked}
          >
            <option value="yes">{t("form.yes")}</option>
            <option value="no">{t("form.no")}</option>
          </select>
        </div>
      </div>

      {(() => {
        const durationDays = parseFloat(args.days || "0");
        const durationSeconds = Math.floor(durationDays * 86400);
        const flowRatePerSec =
          durationSeconds > 0 ? depositVal / BigInt(durationSeconds) : 0n;
        const flowRatePerDay =
          durationDays > 0
            ? depositVal / BigInt(Math.max(1, Math.round(durationDays)))
            : 0n;

        if (depositVal <= 0n) return null;

        return (
          <div
            className="stream-preview"
            style={{
              background: "var(--surface-subtle)",
              border: "1px solid var(--line)",
              borderRadius: "8px",
              padding: "12px 16px",
              marginTop: "14px",
              marginBottom: "14px",
            }}
            aria-label={t("form.preview.aria")}
          >
            <div
              style={{
                fontSize: "0.75rem",
                fontWeight: 700,
                color: "var(--accent2)",
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                marginBottom: "8px",
              }}
            >
              {t("form.preview.title")}
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                gap: "12px",
              }}
            >
              <div>
                <div className="muted" style={{ fontSize: "0.8rem" }}>
                  {t("form.preview.totalDeposit")}
                </div>
                <div className="mono" style={{ fontSize: "1.05rem", fontWeight: 600 }}>
                  {formatToken(depositVal, assetMeta.decimals)} {assetMeta.code}
                </div>
              </div>
              {durationSeconds > 0 && (
                <div>
                  <div className="muted" style={{ fontSize: "0.8rem" }}>
                    {t("form.preview.dailyRate")}
                  </div>
                  <div className="mono" style={{ fontSize: "1.05rem", fontWeight: 600 }}>
                    ~{formatToken(flowRatePerDay, assetMeta.decimals)} {assetMeta.code}
                    {t("form.unitPerDay")}
                  </div>
                </div>
              )}
              {durationSeconds > 0 && (
                <div>
                  <div className="muted" style={{ fontSize: "0.8rem" }}>
                    {t("form.preview.perSecondRate")}
                  </div>
                  <div className="mono" style={{ fontSize: "0.95rem", color: "var(--muted)" }}>
                    ~{formatToken(flowRatePerSec, assetMeta.decimals)} {assetMeta.code}
                    {t("form.unitPerSecond")}
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      <p className="muted">
        {t("form.amountsNote", { decimals: assetMeta.decimals, code: assetMeta.code })}
      </p>

      {policy && (
        <p className="muted" style={{ fontSize: "0.85rem" }}>
          {t("form.policyHeading")}
          {BigInt(policy.minDeposit) > 0n &&
            ` ${t("form.policyMinDeposit")}: ${formatToken(BigInt(policy.minDeposit), assetMeta.decimals)} ${assetMeta.code}`}
          {policy.minDuration > 0 && ` | ${t("form.policyMinDuration")}: ${policy.minDuration}s`}
          {policy.maxDuration > 0 && ` | ${t("form.policyMaxDuration")}: ${policy.maxDuration}s`}
          {BigInt(policy.minRate) > 0n &&
            ` | ${t("form.policyMinRate")}: ${formatToken(BigInt(policy.minRate), assetMeta.decimals)} ${assetMeta.code}${t("form.unitPerSecond")}`}
          {BigInt(policy.maxRate) > 0n &&
            ` | ${t("form.policyMaxRate")}: ${formatToken(BigInt(policy.maxRate), assetMeta.decimals)} ${assetMeta.code}${t("form.unitPerSecond")}`}
        </p>
      )}

      {bands.length > 0 && roleOptions.length > 0 && (
        <div className="row">
          <div>
            <label htmlFor={`${formId}-band-role`}>{t("salaryBands.roleTeamSelect")}</label>
            <select
              id={`${formId}-band-role`}
              value={activeBandRole}
              onChange={(e) => {
                setBandRole(e.target.value);
                setBandAck(false);
                setBandError(null);
              }}
            >
              {roleOptions.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      <SalaryBandWarnings
        rows={bandChecks}
        acknowledged={bandAck}
        onAcknowledgeChange={(next) => {
          setBandAck(next);
          setBandError(null);
        }}
      />

      {bandError && (
        <div role="alert" className="text-[var(--status-danger)] mb-4 text-sm">
          {bandError}
        </div>
      )}

      {policyError && (
        <div role="alert" className="text-[var(--status-danger)] mb-4 text-sm">
          {policyError}
        </div>
      )}

      {formError && (
        <div role="alert" className="err mb-4 text-sm">
          {formError}
        </div>
      )}

      <button type="submit" disabled={busy || !screening.decision.canProceed} aria-busy={busy || undefined}>
        {busy && (
          <span className="spinner" aria-hidden="true" style={{ marginRight: "0.5rem" }}>
            {"◌"}
          </span>
        )}
        {busy ? t("form.submitting") : t("form.submit")}
      </button>
      </form>
    </>
  );
}
