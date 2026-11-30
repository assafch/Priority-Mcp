import type {
  WebSdkForm,
  WebSdkLoginConfig,
  WebSdkModule,
  WebSdkProcStep,
  WebSdkRow,
  WebSdkServerMessage,
} from '../../client/web-sdk.js';

export type {
  WebSdkForm,
  WebSdkLoginConfig,
  WebSdkModule,
  WebSdkProcStep,
  WebSdkRow,
  WebSdkServerMessage,
};

/** Priority Web SDK `inputFields` field descriptor observed on live procedures. */
export interface SdkEditField {
  field?: number;
  fieldName?: string;
  formName?: string;
  title?: string;
  value?: string;
  value2?: string;
  op?: number;
  code?: string;
  readonly?: number | boolean;
  mandatory?: number | boolean;
  [key: string]: unknown;
}

/** Extended procedure handle covering all Priority Web SDK step continuations. */
export interface SdkProcHandle {
  message(ok: 0 | 1): Promise<SdkProcStep>;
  cancel(): Promise<unknown>;
  inputFields?(ok: 0 | 1, data: { EditFields: SdkEditField[] }): Promise<SdkProcStep>;
  inputOptions?(ok: 0 | 1, option: number): Promise<SdkProcStep>;
  inputHelp?(field: number, value?: string): Promise<SdkProcStep>;
  reportOptions?(okOrFormat: number, format?: number): Promise<SdkProcStep>;
  documentOptions?(format: number, pdf: 0 | 1, word: 0 | 1, mode?: string): Promise<SdkProcStep>;
  continueProc?(): Promise<SdkProcStep>;
  clientContinue?(): Promise<SdkProcStep>;
}

/** Extended procedure step payload returned by `procStart` / `activateStart` / continuations. */
export interface SdkProcStep extends WebSdkProcStep {
  proc?: SdkProcHandle;
  input?: {
    title?: string;
    EditFields?: SdkEditField[];
    RadioButtons?: Array<{ index?: number; title?: string; selected?: number }>;
    [key: string]: unknown;
  };
  EditFields?: SdkEditField[];
  Urls?: Array<{ url?: string; datauri?: string; filename?: string; [key: string]: unknown }>;
  url?: string;
  datauri?: string;
  filename?: string;
  formats?: Array<{ id?: number; title?: string; [key: string]: unknown }>;
}

/** Extended form handle adding form-mutation and subform methods used by accounting flows. */
export interface SdkFormHandle extends WebSdkForm {
  fieldUpdate?(column: string, value: string | number): Promise<unknown>;
  saveRow?(backToParent?: number): Promise<unknown>;
  newRow?(): Promise<unknown>;
  delRow?(): Promise<unknown>;
  undo?(): Promise<unknown>;
  clearSearchFilter?(): Promise<unknown>;
  startSubForm?(
    formName: string,
    onMessage: (message: WebSdkServerMessage) => void,
    onUpdate: null,
  ): Promise<SdkFormHandle>;
  activateStart(
    ename: string,
    type: string,
    progress: (...args: unknown[]) => void,
  ): Promise<SdkProcStep>;
}

// ----------------------------------------------------------------- Declarative IPC Contracts ---
// Strictly JSON-serializable (no functions/closures) so contracts cross `child_process.fork` IPC.

export interface LocateFilterClause {
  field: string;
  fromval: string;
  toval?: string;
  op?: string;
}

export interface LocateMatchPredicate {
  /** Exact stringified equality checks on returned row columns. */
  equals?: Record<string, string | number>;
  /** Exact-cent decimal string checks (e.g. `{ TOTPRICE: "123.45" }`), parsed with `parseSdkAmount`. */
  amountFields?: Record<string, string>;
  /** Columns that must be empty/null/undefined. */
  emptyFields?: string[];
  /** Columns that must match regex strings (safe anchored patterns). */
  regexFields?: Record<string, string>;
}

export interface LocateSpec {
  form: string;
  filter: LocateFilterClause[];
  or?: 0 | 1;
  ignorecase?: 0 | 1;
  match?: LocateMatchPredicate;
  /** Default 50 pages. Refuses with `SEARCH_INCOMPLETE` if exceeded while rows still arrive. */
  maxPages?: number;
  /** Default true. Refuses with `ROW_NOT_FOUND` or `ROW_NOT_UNIQUE`. */
  requireUnique?: boolean;
}

export type SdkDateCode = 'Date8' | 'Date10' | 'Date14' | 'auto';

export interface DialogFieldAssignment {
  /** Exact Priority column name (preferred, language-independent). */
  fieldName?: string;
  /** Optional Priority form name qualifier (e.g. `FNCTRANS`). */
  formName?: string;
  /** Fallback HE/EN titles when Priority omits `fieldName`. */
  titles?: string[];
  /** Value to write (ISO `YYYY-MM-DD` when `isDate` is true). */
  value: string;
  /** Optional upper bound (forbidden when `disallowRangeOperators` is true). */
  value2?: string;
  /** Priority dialog operator code (`0` = `=`). Default `0`. */
  op?: number;
  /** When true, `value` is ISO `YYYY-MM-DD` formatted using the field's `code` (`Date8`/`Date10`/`Date14`). */
  isDate?: boolean;
  /** Override date format code; default `'auto'` reads `field.code` and refuses unknown codes. */
  dateCode?: SdkDateCode;
  /** Optional regex that the final assigned value must match (e.g. `^T\\d+$` for CLOSEFNC). */
  valuePattern?: string;
  /** Forbid `*` / `?` wildcard characters in the final value (default true). */
  disallowWildcards?: boolean;
}

export interface InputDialogContract {
  /**
   * When provided, the dialog's editable fields MUST match this exact set (by `fieldName` and
   * optional `formName`) — any missing or unexpected editable field cancels immediately.
   */
  exactEditableFields?: Array<{ fieldName: string; formName?: string }>;
  /** Refuse any editable field not explicitly assigned (default true). */
  disallowExtraEditableFields?: boolean;
  /** Refuse any operator other than `0` (`=`) or non-empty `value2` (default true). */
  disallowRangeOperators?: boolean;
  assignments: DialogFieldAssignment[];
}

export interface InputOptionsContract {
  /** Match option index directly (1-based as Priority uses). */
  matchOption?: number;
  /** Match option title against exact or normalized HE/EN titles. */
  matchTitles?: string[];
}

export interface ProcedureContract {
  kind: 'standalone' | 'activation';
  /** Internal Priority program name (`ename`), e.g. `CLOSEFNC`, `PREPBANKRECON`. */
  name: string;
  /** Program type (`'P'` default, or `'R'`). */
  type?: 'P' | 'R';
  /** Required when `kind === 'activation'`. */
  form?: string;
  /** Required when `kind === 'activation'`. */
  locate?: LocateSpec;
  /** Require `activations['<name>.P'].background === 0` on form activations (default true). */
  requireForeground?: boolean;
  /** Ordered contracts for expected `inputFields` dialogs. Unexpected dialogs cancel immediately. */
  inputDialogs?: InputDialogContract[];
  /** Ordered contracts for expected `inputOptions` choice dialogs. */
  inputOptions?: InputOptionsContract[];
  /** Exact warning prompt texts allowed to be answered OK (`message(1)`). Default none. */
  acceptWarnings?: string[];
  /** Narrow allowlist of case-insensitive substrings allowed on `confirmation` / `question` prompts. Default none. */
  acceptConfirmations?: string[];
  /** Allow `reportOptions` step (used by report/export procedures such as NVATINTERFACE). */
  acceptReportOptions?: boolean;
  /** Preferred report format id when `reportOptions` is presented (defaults to first offered format id or 1). */
  reportFormat?: number;
  /** Download `displayUrl` / `download` files (URL or inline `datauri`) inside the worker with active session cookies. */
  downloadDisplayUrl?: {
    maxBytes?: number;
    allowHttpForTests?: boolean;
  };
  maxSteps?: number;
  stepTimeoutMs?: number;
  endTimeoutMs?: number;
}

export interface FormReadContract {
  form: string;
  filter?: LocateFilterClause[];
  or?: 0 | 1;
  ignorecase?: 0 | 1;
  autoRetrieve?: 0 | 1;
  maxPages?: number;
  /** Optional subform read for one located parent row. */
  subform?: {
    parentLocate: LocateSpec;
    name: string;
    filter?: LocateFilterClause[];
    maxPages?: number;
  };
  stepTimeoutMs?: number;
  endTimeoutMs?: number;
}

export interface FormEditStep {
  action:
    | 'locate'
    | 'setActiveRow'
    | 'newRow'
    | 'fieldUpdate'
    | 'saveRow'
    | 'delRow'
    | 'enterSubform'
    | 'leaveSubform'
    | 'activate';
  locate?: LocateSpec;
  rowIndex?: number;
  column?: string;
  value?: string | number;
  subform?: string;
  /** Direct activation details when `action === 'activate'`. */
  activationName?: string;
  activationType?: 'P' | 'R';
  requireForeground?: boolean;
  acceptWarnings?: string[];
  acceptConfirmations?: string[];
  /** Narrow allowlist of expected intermediate warning substrings/texts valid ONLY during this step. */
  expectedIntermediateWarnings?: string[];
}

export interface FormEditContract {
  form: string;
  autoRetrieve?: 0 | 1;
  steps: FormEditStep[];
  /** Optional post-edit readback filter on the active form. */
  readback?: {
    formName: string;
    maxPages?: number;
  };
  stepTimeoutMs?: number;
  endTimeoutMs?: number;
}

export interface SdkProbeContract {
  form?: string;
  locate?: LocateSpec;
  stepTimeoutMs?: number;
  endTimeoutMs?: number;
}

export type SdkWorkerJob =
  | { kind: 'procedure'; contract: ProcedureContract }
  | { kind: 'form-read'; contract: FormReadContract }
  | { kind: 'form-edit'; contract: FormEditContract }
  | { kind: 'probe'; contract: SdkProbeContract };

export interface DownloadedNetfile {
  url: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  contentBase64: string;
}

export interface SdkStepTrace {
  type?: string;
  messagetype?: string;
  message?: string;
  action: string;
}

export interface SdkJobResult {
  ok: boolean;
  /** True once any mutating SDK call (`procStart`, `activateStart`, `fieldUpdate`, `saveRow`, `delRow`) was invoked. */
  dispatched: boolean;
  outcome: 'end' | 'end-with-message' | 'cancelled' | 'failed' | 'ok';
  steps: SdkStepTrace[];
  formMessages: WebSdkServerMessage[];
  rows?: WebSdkRow[];
  matchedRowIndex?: number;
  matchedRow?: WebSdkRow;
  downloads?: DownloadedNetfile[];
  cancelConfirmed?: boolean;
  teardownTimedOut?: boolean;
  /** True when the SDK session/worker state is untrusted and must be terminated before reuse. */
  poisoned?: boolean;
  errorCode?: string;
  error?: string;
}
