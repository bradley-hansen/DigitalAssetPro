// Workers have no global Buffer; @ton/core needs one.
import { Buffer as B } from "buffer";
export const Buffer = globalThis.Buffer || B;
