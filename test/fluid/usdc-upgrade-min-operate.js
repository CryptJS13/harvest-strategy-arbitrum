const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_USDC");

// Developed and tested at blockNumber 531443125

const usdc = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const weth = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const fluid = "0x61E030A56D33e8260FdD81f03B162A79Fe3449Cd";

runMinOperateSuite({
  name: "Arbitrum Mainnet Fluid Lend USDC - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0x58677351d11F8941c7199c49aa7379A156404972",
  underlying: usdc,
  underlyingWhale: "0x724dc807b04555b71ed48a6896b6F41593b8C637",
  // a real depositor of the vault at the pinned block
  holder: "0x49f4d0222c880d4780b636662f5f18f572f2f88a",
  holderShares: "100000000",
  // every holder of the vault at the pinned block, the largest first
  holders: [
    "0x49f4d0222c880d4780b636662f5f18f572f2f88a",
    "0x6a74649acfd7822ae8fb78463a9f2192752e5aa2",
    "0xcbe4d68dda8f956bccb1f03c0d80e373be5aaf03",
    "0xc015d83e24fdde23100ad1e9bad837878fbfab94",
    "0x7fbfd8cda97c0221b39c581c34afd24c523a3990",
    "0xe63be7b53f644eacd99a321ba21264e3d6685e54",
  ],
  // the reward tokens the upgrade configures
  rewardTokens: [fluid],
  // No FLUID is sent to the strategy here: selling rewards is covered by the *-upgrade-rewards.js
  // tests at their own block.
  fluid: null,
  fluidWhale: null,
  fluidMin: "10000",          // 0.01 USDC
  dust: "5000",               // above the strategy's own 1e2 threshold, below the Fluid minimum
  farmerBalance: "20000000000",
  depositAmount: "5000000000", // 5,000 USDC
  tinyDeposit: "100",          // a holder worth far less than the Fluid minimum
  liquidation: [
    {"uniV3": [fluid, weth]},
    {"uniV3": [fluid, weth, usdc]},
  ],
  uniV3Fee: [
    [fluid, weth, 10000],
  ],
});
