/** Common Priority entity types used across tools */

export interface PriorityCustomer {
  CUSTNAME: string;
  CUSTDES: string;
  PHONE?: string;
  EMAIL?: string;
  WTAXNUM?: string;
  STATDES?: string;
  AGENTNAME?: string;
  SNAME?: string; // legacy sales rep fallback
  PCUSTNAME?: string;
  PAYCODE?: string;
  PAYDES?: string;
  MAX_CREDIT?: number;
  MAX_OBLIGO?: number;
  CTYPENAME?: string;
  SPEC1?: string;
  CUSTREMARK?: string;
  CUSTBALANCE?: number;
  CREDITLIMIT?: number; // legacy credit-limit fallback
  [key: string]: unknown;
}

export interface PaginationParams {
  top?: number;
  skip?: number;
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}
