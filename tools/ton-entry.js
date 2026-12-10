// Minimal TON + STON.fi surface for the dap-otp Worker (W5 wallet signing for the $MISSION buy). Built with esbuild; see tools/build-ton-lite.sh.
export { Address, beginCell, internal, external, storeMessage, SendMode, Cell } from "@ton/core";
export { WalletContractV5R1 } from "@ton/ton";
export { mnemonicToPrivateKey, mnemonicValidate } from "@ton/crypto";
export { DEX, pTON } from "@ston-fi/sdk";
