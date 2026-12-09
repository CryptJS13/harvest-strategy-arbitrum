const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_USDT");

// Developed and tested at blockNumber 531443125

const usdt = "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9";
const weth = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const fluid = "0x61E030A56D33e8260FdD81f03B162A79Fe3449Cd";

runMinOperateSuite({
  name: "Arbitrum Mainnet Fluid Lend USDT - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0x5189dcB7CDAB823915865817778032d2a6fC8108",
  underlying: usdt,
  underlyingWhale: "0x6ab707Aca953eDAeFBc4fD23bA73294241490620",
  // this vault runs an older implementation that does not hard work on withdraw: no holder check
  holder: null,
  noHardWorkOnWithdraw: true,
  // every holder of the vault at the pinned block, the largest first
  holders: [
    "0x5528c922454e17e1e980dc01c80d23b98082bf1e",
    "0x9a4c49ddf23cc599bb94d00b299525bd46160bea",
    "0x6a74649acfd7822ae8fb78463a9f2192752e5aa2",
    "0x7b8a84f9fcff2546d4992e154fdba49e5015dd97",
    "0xeda8dec60b6c2055b61939dda41e9173bab372b2",
  ],
  // the reward tokens the upgrade configures
  rewardTokens: [fluid],
  // No FLUID is sent to the strategy here: selling rewards is covered by the *-upgrade-rewards.js
  // tests at their own block.
  fluid: null,
  fluidWhale: null,
  fluidMin: "10000",          // 0.01 USDT
  dust: "5000",               // above the strategy's own 1e2 threshold, below the Fluid minimum
  farmerBalance: "20000000000",
  depositAmount: "5000000000", // 5,000 USDT
  tinyDeposit: "100",          // a holder worth far less than the Fluid minimum
  liquidation: [
    {"uniV3": [fluid, weth]},
    {"uniV3": [fluid, weth, usdt]},
  ],
  uniV3Fee: [
    [fluid, weth, 10000],
  ],
});
