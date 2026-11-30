import { SdkContractError } from './errors.js';
import type {
  DialogFieldAssignment,
  InputDialogContract,
  InputOptionsContract,
  SdkDateCode,
  SdkEditField,
  SdkProcStep,
} from './types.js';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Format an ISO `YYYY-MM-DD` date for a Priority SDK input dialog according to `code`.
 * Refuses unknown date codes instead of guessing day/month ordering.
 */
export function formatSdkDate(isoDate: string, code: string): string {
  const match = ISO_DATE_RE.exec(isoDate.trim());
  if (!match) {
    throw new SdkContractError('INVALID_DATE', `Expected ISO YYYY-MM-DD date, got "${isoDate}".`);
  }
  const [, yyyy, mm, dd] = match;
  const normalized = code.trim();
  if (normalized === 'Date8') return `${dd}/${mm}/${yyyy.slice(2)}`;
  if (normalized === 'Date10') return `${dd}/${mm}/${yyyy}`;
  if (normalized === 'Date14') return `${dd}/${mm}/${yyyy} 00:00`;
  throw new SdkContractError(
    'UNKNOWN_DATE_CODE',
    `Unsupported Priority SDK date field code "${code}"; refusing to guess date format.`,
  );
}

function isEditableField(field: SdkEditField): boolean {
  return field.readonly !== 1 && field.readonly !== true;
}

function normalizeTitle(raw: string | undefined): string {
  return (raw ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function fieldMatchesAssignment(field: SdkEditField, assignment: DialogFieldAssignment): boolean {
  if (assignment.fieldName) {
    const colOk = (field.fieldName ?? '').toUpperCase() === assignment.fieldName.toUpperCase();
    if (!colOk) return false;
    if (assignment.formName) {
      return (field.formName ?? '').toUpperCase() === assignment.formName.toUpperCase();
    }
    return true;
  }
  if (assignment.titles?.length) {
    const title = normalizeTitle(field.title);
    return assignment.titles.some((t) => normalizeTitle(t) === title);
  }
  return false;
}

export function extractEditFields(step: SdkProcStep): SdkEditField[] {
  const fields = step.input?.EditFields ?? step.EditFields;
  if (!Array.isArray(fields)) {
    throw new SdkContractError(
      'DIALOG_SHAPE_MISMATCH',
      'Priority inputFields step did not contain an EditFields array.',
    );
  }
  return fields;
}

/**
 * Validate a Priority `inputFields` dialog against `contract` and build a FRESH payload from
 * scratch (never carrying over server-prefilled wildcards like `*` on `CLOSEFNC`).
 */
export function buildStrictInputFieldsPayload(
  step: SdkProcStep,
  contract: InputDialogContract,
): { EditFields: SdkEditField[] } {
  const serverFields = extractEditFields(step);
  const editable = serverFields.filter(isEditableField);
  const disallowExtra = contract.disallowExtraEditableFields !== false;
  const disallowRange = contract.disallowRangeOperators !== false;

  // 1. Strict shape verification (e.g. CLOSEFNC MUST expose exactly one editable field: FNCTRANS.FNCNUM)
  if (contract.exactEditableFields) {
    if (editable.length !== contract.exactEditableFields.length) {
      throw new SdkContractError(
        'DIALOG_SHAPE_MISMATCH',
        `Expected ${contract.exactEditableFields.length} editable dialog field(s), observed ${editable.length}.`,
      );
    }
    for (const expected of contract.exactEditableFields) {
      const matched = editable.filter(
        (f) =>
          (f.fieldName ?? '').toUpperCase() === expected.fieldName.toUpperCase() &&
          (!expected.formName ||
            (f.formName ?? '').toUpperCase() === expected.formName.toUpperCase()),
      );
      if (matched.length !== 1) {
        throw new SdkContractError(
          'DIALOG_SHAPE_MISMATCH',
          `Expected exact editable field ${expected.formName ? `${expected.formName}.` : ''}${expected.fieldName}, matched ${matched.length}.`,
        );
      }
    }
  }

  // 2. Match every assignment uniquely to one editable field.
  const assignedIndexes = new Set<number>();
  const built: SdkEditField[] = [];

  for (const assignment of contract.assignments) {
    const matches = editable
      .map((field, idx) => ({ field, idx }))
      .filter(({ field }) => fieldMatchesAssignment(field, assignment));

    if (matches.length !== 1) {
      throw new SdkContractError(
        'DIALOG_FIELD_UNMATCHED',
        `Assignment for ${assignment.fieldName ?? assignment.titles?.join('/') ?? 'unknown'} matched ${matches.length} editable dialog field(s); expected 1.`,
      );
    }

    const { field, idx } = matches[0];
    if (assignedIndexes.has(idx)) {
      throw new SdkContractError(
        'DIALOG_FIELD_DUPLICATE',
        `Dialog field ${field.fieldName ?? String(field.field)} was assigned more than once.`,
      );
    }
    assignedIndexes.add(idx);

    const op = assignment.op ?? 0;
    const value2 = assignment.value2 ?? '';
    if (disallowRange && (op !== 0 || value2 !== '')) {
      throw new SdkContractError(
        'DIALOG_RANGE_FORBIDDEN',
        `Range operators/bounds are forbidden on strict dialog field ${field.fieldName ?? String(field.field)} (op=${op}).`,
      );
    }

    let formattedValue = assignment.value;
    if (assignment.isDate) {
      const dateCode: SdkDateCode = assignment.dateCode ?? 'auto';
      const resolvedCode = dateCode === 'auto' ? String(field.code ?? '') : dateCode;
      formattedValue = formatSdkDate(assignment.value, resolvedCode);
    }

    if (assignment.disallowWildcards !== false && /[*?]/.test(formattedValue)) {
      throw new SdkContractError(
        'DIALOG_WILDCARD_FORBIDDEN',
        `Wildcard characters are forbidden in dialog value for ${field.fieldName ?? String(field.field)}.`,
      );
    }

    if (assignment.valuePattern) {
      const re = new RegExp(assignment.valuePattern);
      if (!re.test(formattedValue)) {
        throw new SdkContractError(
          'DIALOG_VALUE_PATTERN_MISMATCH',
          `Assigned value for ${field.fieldName ?? String(field.field)} did not match required pattern ${assignment.valuePattern}.`,
        );
      }
    }

    // Build a fresh field record from scratch so any pre-filled server wildcard (`*`) or `value2`
    // is completely replaced and verified before dispatch.
    const entry: SdkEditField = {
      ...(field.field !== undefined ? { field: field.field } : {}),
      ...(field.fieldName !== undefined ? { fieldName: field.fieldName } : {}),
      ...(field.formName !== undefined ? { formName: field.formName } : {}),
      op,
      value: formattedValue,
      value2,
    };
    built.push(entry);
  }

  // 3. Refuse extra unassigned editable fields (prevents accidental wildcard filter submission).
  if (disallowExtra && assignedIndexes.size !== editable.length) {
    const extras = editable
      .filter((_, idx) => !assignedIndexes.has(idx))
      .map((f) => f.fieldName ?? f.title ?? String(f.field ?? 'unknown'));
    throw new SdkContractError(
      'DIALOG_EXTRA_EDITABLE_FIELDS',
      `Refusing dialog with unassigned editable field(s): ${extras.join(', ')}.`,
    );
  }

  return { EditFields: built };
}

/**
 * Resolve an `inputOptions` step choice uniquely by index or HE/EN title.
 */
export function resolveInputOptionChoice(
  step: SdkProcStep,
  contract: InputOptionsContract,
): number {
  const buttons = step.input?.RadioButtons;
  if (contract.matchOption !== undefined) {
    if (Array.isArray(buttons) && buttons.length > 0) {
      const found = buttons.find((b) => b.index === contract.matchOption);
      if (!found) {
        throw new SdkContractError(
          'OPTION_NOT_FOUND',
          `Option index ${contract.matchOption} was not present in Priority inputOptions.`,
        );
      }
    }
    return contract.matchOption;
  }

  if (!Array.isArray(buttons) || !contract.matchTitles?.length) {
    throw new SdkContractError(
      'OPTION_CONTRACT_INVALID',
      'inputOptions step requires RadioButtons and matchTitles or matchOption.',
    );
  }

  const wanted = new Set(contract.matchTitles.map((t) => normalizeTitle(t)));
  const matches = buttons.filter((b) => wanted.has(normalizeTitle(b.title)));
  if (matches.length !== 1 || typeof matches[0].index !== 'number') {
    throw new SdkContractError(
      matches.length === 0 ? 'OPTION_NOT_FOUND' : 'OPTION_AMBIGUOUS',
      `inputOptions titles [${contract.matchTitles.join(', ')}] matched ${matches.length} option(s).`,
    );
  }
  return matches[0].index;
}
