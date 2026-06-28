import React, { useState } from "react";
import { ethers } from "ethers";

/*
Simple swap page:
- Fees: 2% (FEE_BPS = 200)
- Fee is taken in the input token by transferring feeAmount to FEE_ADDRESS,
  then swapping the remaining tokens via a UniswapV2-compatible router.

Notes:
- FEE_ADDRESS is set to the requested address.
- Replace UNISWAP_ROUTER_ADDRESS with the router for the network you're using.
- This uses UniswapV2-style router functions (getAmountsOut, swapExactTokensForTokens).
*/

const FEE_BPS = 200; // 2.00% (basis points)
const FEE_ADDRESS = "0x28766525786B62d924d104328976966c74c30496"; // fee receiving address (updated)
const UNISWAP_ROUTER_ADDRESS = "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D"; // Uniswap V2 router (Ethereum mainnet)
const DEADLINE_SECONDS = 60 * 10; // 10 minutes

// Minimal ERC20 ABI
const ERC20_ABI = [
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

// Minimal Router ABI (Uniswap V2)
const ROUTER_ABI = [
  "function getAmountsOut(uint256 amountIn, address[] memory path) view returns (uint256[] memory amounts)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) returns (uint256[] memory amounts)"
];

export default function SwapPage() {
  const [provider, setProvider] = useState(null);
  const [signer, setSigner] = useState(null);
  const [account, setAccount] = useState(null);
  const [inputToken, setInputToken] = useState("");
  const [outputToken, setOutputToken] = useState("");
  const [amountIn, setAmountIn] = useState("");
  const [status, setStatus] = useState("");
  const [estimate, setEstimate] = useState(null);
  const [slippage, setSlippage] = useState(1); // percent

  async function connectWallet() {
    if (!window.ethereum) {
      alert("Please install MetaMask or another Ethereum wallet.");
      return;
    }
    const p = new ethers.providers.Web3Provider(window.ethereum, "any");
    await p.send("eth_requestAccounts", []);
    const s = p.getSigner();
    const a = await s.getAddress();
    setProvider(p);
    setSigner(s);
    setAccount(a);
    setStatus("Wallet connected: " + a);
  }

  function toBps(percent) {
    return Math.max(0, Math.min(100, Number(percent)));
  }

  async function getDecimals(tokenAddr) {
    const token = new ethers.Contract(tokenAddr, ERC20_ABI, provider);
    const dec = await token.decimals();
    return dec;
  }

  async function fetchEstimate() {
    if (!provider || !inputToken || !outputToken || !amountIn) {
      setEstimate(null);
      return;
    }
    try {
      const decimals = await getDecimals(inputToken);
      const parsed = ethers.utils.parseUnits(amountIn, decimals);
      const router = new ethers.Contract(UNISWAP_ROUTER_ADDRESS, ROUTER_ABI, provider);
      const path = [inputToken, outputToken];
      const amounts = await router.getAmountsOut(parsed, path);
      // amounts is array [amountIn, amountOut]
      const amountOut = amounts[amounts.length - 1];
      // account for fee: we swap 98% of amountIn
      const feeAmount = parsed.mul(FEE_BPS).div(10000);
      const remaining = parsed.sub(feeAmount);
      const amountsAfterFee = await router.getAmountsOut(remaining, path);
      const amountOutAfterFee = amountsAfterFee[amountsAfterFee.length - 1];
      setEstimate({
        amountOut: amountOutAfterFee.toString(),
        rawAmountOut: amountOut.toString(),
        feeAmount: feeAmount.toString(),
        remaining: remaining.toString(),
        inputDecimals: decimals
      });
      setStatus("Estimate updated");
    } catch (err) {
      console.error(err);
      setEstimate(null);
      setStatus("Could not fetch estimate: " + (err.message || err));
    }
  }

  async function approveIfNeeded(tokenAddr, spender, amount, signerInstance) {
    const token = new ethers.Contract(tokenAddr, ERC20_ABI, signerInstance);
    const owner = await signerInstance.getAddress();
    const allowance = await token.allowance(owner, spender);
    if (allowance.gte(amount)) {
      return true;
    }
    setStatus("Approving token for " + spender + " ...");
    const tx = await token.approve(spender, amount);
    setStatus("Approve tx sent: " + tx.hash);
    await tx.wait();
    setStatus("Approve confirmed");
    return true;
  }

  async function doSwap() {
    if (!signer) {
      alert("Connect wallet first");
      return;
    }
    if (!inputToken || !outputToken || !amountIn) {
      alert("Fill token addresses and amount");
      return;
    }
    setStatus("Preparing swap...");
    try {
      const tokenIn = new ethers.Contract(inputToken, ERC20_ABI, signer);
      const decimals = await tokenIn.decimals();
      const parsedAmount = ethers.utils.parseUnits(amountIn, decimals);
      const feeAmount = parsedAmount.mul(FEE_BPS).div(10000); // 2%
      const remaining = parsedAmount.sub(feeAmount);

      // 1) Transfer fee to fee address (token.transfer)
      setStatus("Transferring fee (" + (Number(FEE_BPS) / 100).toFixed(2) + "%) to fee wallet...");
      // ensure the token is approved for transferFrom? No — token.transfer uses user's signer and moves tokens directly.
      const txFee = await tokenIn.transfer(FEE_ADDRESS, feeAmount);
      setStatus("Fee transfer sent: " + txFee.hash);
      await txFee.wait();
      setStatus("Fee transferred");

      // 2) Approve router to spend remaining tokens if needed
      const routerAddr = UNISWAP_ROUTER_ADDRESS;
      await approveIfNeeded(inputToken, routerAddr, remaining, signer);

      // 3) Build swap
      const router = new ethers.Contract(UNISWAP_ROUTER_ADDRESS, ROUTER_ABI, signer);
      const path = [inputToken, outputToken];

      // get expected amountsOut for remaining
      const providerRouter = new ethers.Contract(UNISWAP_ROUTER_ADDRESS, ROUTER_ABI, provider);
      const amountsOut = await providerRouter.getAmountsOut(remaining, path);
      const expectedOut = amountsOut[amountsOut.length - 1];

      // calculate min amount after slippage
      const slippagePct = toBps(slippage) / 100;
      const amountOutMin = expectedOut.mul(Math.floor((100 - slippagePct * 100))).div(100);

      const to = await signer.getAddress();
      const deadline = Math.floor(Date.now() / 1000) + DEADLINE_SECONDS;

      setStatus("Sending swap transaction...");
      const txSwap = await router.swapExactTokensForTokens(
        remaining,
        amountOutMin,
        path,
        to,
        deadline
      );
      setStatus("Swap tx sent: " + txSwap.hash);
      await txSwap.wait();
      setStatus("Swap complete: " + txSwap.hash);
    } catch (err) {
      console.error(err);
      setStatus("Swap failed: " + (err.message || err));
    }
  }

  return (
    <div style={{ padding: 24, maxWidth: 760, margin: "0 auto", fontFamily: "Arial, sans-serif" }}>
      <h2>CoinZone — Swap (2% fee)</h2>
      {!account ? (
        <button onClick={connectWallet}>Connect Wallet</button>
      ) : (
        <div>
          <div style={{ marginBottom: 8 }}>Connected: {account}</div>
        </div>
      )}

      <div style={{ marginTop: 16 }}>
        <label>Input Token Address (ERC-20)</label><br />
        <input style={{ width: "100%" }} value={inputToken} onChange={e => setInputToken(e.target.value)} placeholder="0x..." />
      </div>

      <div style={{ marginTop: 12 }}>
        <label>Output Token Address (ERC-20)</label><br />
        <input style={{ width: "100%" }} value={outputToken} onChange={e => setOutputToken(e.target.value)} placeholder="0x..." />
      </div>

      <div style={{ marginTop: 12 }}>
        <label>Amount (input token)</label><br />
        <input style={{ width: "100%" }} value={amountIn} onChange={e => setAmountIn(e.target.value)} placeholder="e.g., 1.5" />
      </div>

      <div style={{ marginTop: 12 }}>
        <label>Slippage tolerance (%)</label><br />
        <input type="number" value={slippage} onChange={e => setSlippage(e.target.value)} style={{ width: 120 }} />
      </div>

      <div style={{ marginTop: 12 }}>
        <button onClick={fetchEstimate}>Get estimate</button>
        <button style={{ marginLeft: 8 }} onClick={doSwap}>Swap (charges 2% fee)</button>
      </div>

      <div style={{ marginTop: 16 }}>
        <strong>Status:</strong> {status}
      </div>

      {estimate && (
        <div style={{ marginTop: 12, padding: 12, border: "1px solid #ddd" }}>
          <div>Fee (2%): {ethers.utils.formatUnits(estimate.feeAmount, estimate.inputDecimals)} (input token)</div>
          <div>Amount swapped (98%): {ethers.utils.formatUnits(estimate.remaining, estimate.inputDecimals)}</div>
          <div>
            Estimated output (after fee): {ethers.utils.formatUnits(estimate.amountOut, 18)} (display depends on token decimals)
          </div>
        </div>
      )}

      <div style={{ marginTop: 18, color: "#666", fontSize: 13 }}>
        <p>Notes: This page sends the 2% fee to {FEE_ADDRESS}. Replace that address and the router address with the correct ones for your network. Test on testnet first.</p>
      </div>
    </div>
  );
}
