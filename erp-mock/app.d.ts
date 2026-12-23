import type { IncomingMessage, ServerResponse } from "node:http";

export declare const ERP_SECRET_DEFAULT: string;

export declare function makeErpHandler(
  secret?: string
): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
