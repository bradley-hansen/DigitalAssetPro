// Minimal ethers v6 surface for the dap-otp Worker (tx encode/sign, ABI). Built with esbuild; see tools/build-ethers-lite.sh.
export { SigningKey, Transaction, Interface, getAddress, computeAddress, parseUnits, formatUnits, keccak256, id, zeroPadValue } from "ethers";
export { secp256k1 } from "@noble/curves/secp256k1";
