const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_ETH");

// Developed and tested at blockNumber 531443125

const weth = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";

runMinOperateSuite({
  name: "Arbitrum Mainnet Fluid Lend ETH - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0xE351c30c1B7Da09df89D1C8528ce7110D0702d23",
  underlying: weth,
  underlyingWhale: "0xe50fA9b3c56FfB159cB0FCA61F5c9D750e8128c8",
  // a real depositor of the vault at the pinned block
  holder: "0xce4d997a3b404f9eaa796f89deae40747d3647b7",
  holderShares: "10000000000000000",
  // the live ETH implementation is an older one: its full exit pays the pending fee out, so it reverts too
  liveFullExitReverts: true,
  // no reward tokens are configured on the ETH strategy
  fluid: null,
  fluidWhale: null,
  fluidMin: "1000000000000",  // 1e12 wei
  dust: "500000000000",       // above the strategy's own 1e2 threshold, below the Fluid minimum
  farmerBalance: "20000000000000000000",
  depositAmount: "5000000000000000000", // 5 WETH
  liquidation: undefined,
  uniV3Fee: undefined,
});
