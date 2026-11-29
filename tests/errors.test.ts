import { describe, expect, it } from 'vitest';
import { PriorityError, parsePriorityErrorBody, toMcpError } from '../src/client/errors.js';

describe('parsePriorityErrorBody', () => {
  it('parses odata.error format', () => {
    const body = { 'odata.error': { code: '123', message: { value: 'Not found' } } };
    expect(parsePriorityErrorBody(body)).toEqual({ message: 'Not found', code: '123' });
  });

  it('parses simple message', () => {
    expect(parsePriorityErrorBody({ message: 'fail' })).toEqual({ message: 'fail' });
  });

  it('handles string body', () => {
    expect(parsePriorityErrorBody('raw error')).toEqual({ message: 'raw error' });
  });

  it('parses Priority FORM.InterfaceErrors (single object, array, and nested subform)', () => {
    expect(
      parsePriorityErrorBody({
        FORM: { InterfaceErrors: { text: 'הזמנת הרכש עדיין בטיוטה' } },
      }),
    ).toEqual({ message: 'הזמנת הרכש עדיין בטיוטה' });

    expect(
      parsePriorityErrorBody({
        FORM: {
          InterfaceErrors: [{ text: 'שגיאה ראשונה' }, { text: 'שגיאה שנייה' }],
        },
      }),
    ).toEqual({ message: 'שגיאה ראשונה; שגיאה שנייה' });

    expect(
      parsePriorityErrorBody({
        FORM: {
          PINVOICEITEMS_SUBFORM: {
            InterfaceErrors: { text: 'קוד מטבע לא קיים' },
          },
        },
      }),
    ).toEqual({ message: 'קוד מטבע לא קיים' });
  });

  it('falls back to serialized JSON for unrecognized non-empty error objects', () => {
    expect(parsePriorityErrorBody({ detail: 'unexpected shape' })).toEqual({
      message: '{"detail":"unexpected shape"}',
    });
    expect(parsePriorityErrorBody({})).toEqual({ message: 'Unknown error' });
  });
});

describe('toMcpError', () => {
  it('maps 401 to auth error', () => {
    const err = new PriorityError('bad creds', 401);
    const mcp = toMcpError(err);
    expect(mcp.message).toContain('Authentication failed');
  });

  it('maps 404 with suggestion', () => {
    const err = new PriorityError('not found', 404, undefined, 'Try searching first');
    const mcp = toMcpError(err);
    expect(mcp.message).toContain('Try searching first');
  });

  it('appends a self-correcting hint for 501 unsupported function', () => {
    const err = new PriorityError('Function "contains" is not supported', 501);
    const mcp = toMcpError(err);
    expect(mcp.message).toContain('does not support');
    expect(mcp.message.toLowerCase()).toContain('contains');
    expect(mcp.message).toContain('priority_search_customers');
  });

  it('appends a field-name hint for 400 unknown-property errors', () => {
    const err = new PriorityError(
      "Could not find a property named 'CURDATE' on type 'Priority.OData.AINVOICES'.",
      400,
    );
    const mcp = toMcpError(err);
    expect(mcp.message).toContain("'CURDATE' does not exist");
    expect(mcp.message).toContain('AINVOICES');
    expect(mcp.message).toContain('priority_describe_form');
  });

  it('names the function in the 501 hint for single- AND double-quoted messages', () => {
    for (const msg of [
      'Function "contains" is not supported',
      "Function 'contains' is not supported",
    ]) {
      const m = toMcpError(new PriorityError(msg, 500)).message;
      expect(m).toContain("'contains' function");
    }
  });

  it('does NOT give string-function advice for unrelated "is not supported" messages', () => {
    const err = new PriorityError("The query option '$apply' is not supported", 400);
    const mcp = toMcpError(err);
    expect(mcp.message).not.toContain('priority_search_customers');
  });

  it('explains a "form not enabled for API" 400 (the blocked-form family)', () => {
    const err = new PriorityError('לא ניתן להפעיל API למסך זה.', 400);
    const mcp = toMcpError(err);
    expect(mcp.message).toContain('not enabled for the API');
    expect(mcp.message).toContain('priority_list_forms');
  });

  it('adds a missing-key $expand/$select hint for HTTP 200 truncated JSON responses', () => {
    const obligoErr = new PriorityError(
      'Priority returned a success response with an invalid JSON body.',
      200,
      undefined,
      undefined,
      '{"value":[{"CUSTNAME":"C1001",',
      undefined,
      { form: 'OBLIGO', keyed: false },
    );
    const obligoMsg = toMcpError(obligoErr).message;
    expect(obligoMsg).toContain('Priority 23');
    expect(obligoMsg).toContain('For OBLIGO, include its key field (CUST) in $select');

    const unknownErr = new PriorityError(
      'Priority returned a success response with an invalid JSON body.',
      200,
      undefined,
      undefined,
      '{"value":[{"X":1',
      undefined,
      { form: 'CUSTOM_FORM', keyed: false },
    );
    const unknownMsg = toMcpError(unknownErr).message;
    expect(unknownMsg).toContain("priority_describe_form({ form: 'CUSTOM_FORM' })");
  });
});
