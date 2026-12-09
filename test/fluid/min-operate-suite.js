// Shared suite for the Fluid "minimum operate amount" upgrade tests.
//
// Since Fluid's Liquidity layer upgrade of 2026-12-07 (Arbitrum block 531228184) every supply or
// withdraw below a per-token minimum reverts with FluidLiquidityError(11024), OperateAmountTooSmall.
// The minimum is 1e4 for USDC and USDT and 1e12 wei for ETH at the block these tests are pinned to.
//
// Each asset has its own thin test file that calls runMinOperateSuite with its addresses.
//
// The upgraded strategy keeps its Fluid position either empty or at minPosition() (twice Fluid's minimum)
// and above, up to the unit or two that Fluid rounds away, where it decides it: a withdrawal that would
// leave less takes everything out, a supply that would make a smaller position waits in the strategy, and
// a fee whose payment would leave less is paid out of the whole position. The USDC and ETH vaults run a hard work on every deposit and withdrawal;
// the USDT vault does not.
const Utils = require("../utilities/Utils.js");
const {
  impersonates,
  setupCoreProtocol,
  depositVault,
} = require("../utilities/hh-utils.js");
const {
  setStorageAt,
  setBalance,
  takeSnapshot,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const addresses = require("../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("IERC20");
const IERC4626 = artifacts.require("contracts/base/interface/IERC4626.sol:IERC4626");
const Vault = artifacts.require("VaultV2");
const IController = artifacts.require("IController");
const IUpgradeableStrategy = artifacts.require("IUpgradeableStrategy");
const StrategyProxy = artifacts.require("StrategyProxy");

// eip1967.strategyStorage.pendingFee and eip1967.strategyStorage.storedSupplied
const PENDING_FEE_SLOT = "0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97";
const STORED_SUPPLIED_SLOT = "0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2";
// the rewardTokens array (its length) sits in the first regular slot after Initializable
const REWARD_TOKENS_SLOT = 1;

// FluidLiquidityError(uint256) selector and the OperateAmountTooSmall code (11024 = 0x2b10)
const FLUID_LIQUIDITY_ERROR = "dcab82e2";
const OPERATE_AMOUNT_TOO_SMALL = "2b10";

const FEE_REDEEM_SKIPPED = "FeeRedeemSkipped(uint256)";
const SUPPLY_SKIPPED = "SupplySkipped(uint256)";
const PROFIT_LOG = "ProfitLogInReward(address,uint256,uint256,uint256)";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

async function expectOperateAmountTooSmall(promise, what) {
  let message = null;
  try {
    await promise;
  } catch (e) {
    message = e.message;
  }
  assert.notEqual(message, null, what + " was expected to revert but it went through");
  assert.equal(
    message.includes(FLUID_LIQUIDITY_ERROR) && message.includes(OPERATE_AMOUNT_TOO_SMALL),
    true,
    what + " reverted for a different reason: " + message
  );
}

// The logs that `emitter` wrote in `tx` for the event with the given signature.
function logsOf(tx, emitter, signature) {
  const topic = web3.utils.keccak256(signature);
  return tx.receipt.rawLogs.filter(
    log => log.address.toLowerCase() == emitter.toLowerCase() && log.topics[0] == topic
  );
}

// The n-th 32-byte word of a log's data, as a number.
function word(log, n) {
  return new BigNumber("0x" + log.data.slice(2 + 64 * n, 2 + 64 * (n + 1)));
}

// An address as a 32-byte log topic.
function pad(address) {
  return "0x" + address.slice(2).toLowerCase().padStart(64, "0");
}

// The sum of `token` that went from `from` to `to` in `tx`.
function transferred(tx, token, from, to) {
  return logsOf(tx, token, "Transfer(address,address,uint256)")
    .filter(log => log.topics[1] == pad(from) && log.topics[2] == pad(to))
    .reduce((sum, log) => sum.plus(word(log, 0)), new BigNumber(0));
}

// The next transaction is mined one second after the latest block, however long the calls in between
// take. Keeps the interest that accrues between a read and the transaction it prepares the same on every run.
async function nextBlockRightAway() {
  await time.setNextBlockTimestamp((await time.latest()) + 1);
}

function runMinOperateSuite(config) {
  describe(config.name, function() {
    let accounts;
    let underlying;
    let governance;
    let farmer1;
    let farmer2;
    let controller;
    let vault;
    let strategy;
    let stateBeforeUpgrade;

    const fluidMin = new BigNumber(config.fluidMin);
    const deposit = new BigNumber(config.depositAmount);
    // the USDC and ETH vaults run a hard work on every deposit and withdrawal, the USDT vault does not
    const hardWorksOnDepositAndWithdraw = !config.noHardWorkOnWithdraw;

    async function bn(promise) {
      return new BigNumber(await promise);
    }

    async function writeSlot(target, slot, value) {
      await setStorageAt(target, slot, "0x" + new BigNumber(value).toString(16));
    }

    // Puts the strategy in the state "the pending fee is `fee` and nothing else has accrued yet".
    // The few seconds of interest until the next transaction still add a little to it.
    async function setPendingFee(fee) {
      await writeSlot(strategy.address, STORED_SUPPLIED_SLOT, await bn(strategy.currentBalance()));
      await writeSlot(strategy.address, PENDING_FEE_SLOT, fee);
    }

    // Same, but the next accrual adds nothing at all, so the pending fee is exactly `fee` when the
    // next hard work looks at it. Only to be followed directly by a hard work, which resets the
    // stored balance that is nudged up here.
    async function setPendingFeeExactly(fee) {
      const current = await bn(strategy.currentBalance());
      await writeSlot(strategy.address, STORED_SUPPLIED_SLOT, current.times(10001).idiv(10000).plus(1));
      await writeSlot(strategy.address, PENDING_FEE_SLOT, fee);
    }

    // What the upgrade must leave alone.
    async function readState(target) {
      return {
        fToken: await target.fToken(),
        underlying: await target.underlying(),
        vault: await target.vault(),
        rewardToken: await target.rewardToken(),
        pendingFee: await web3.eth.getStorageAt(target.address, PENDING_FEE_SLOT),
        storedSupplied: await web3.eth.getStorageAt(target.address, STORED_SUPPLIED_SLOT),
        rewardTokensLength: await web3.eth.getStorageAt(target.address, REWARD_TOKENS_SLOT),
      };
    }

    // What the upgrade must leave alone, with the reward configuration in full.
    async function readStateAndRewards(target) {
      const state = await readState(target);
      const length = new BigNumber(state.rewardTokensLength).toNumber();
      const rewards = [];
      for (let i = 0; i < length; i++) {
        const token = await target.rewardTokens(i);
        rewards.push({
          token: token,
          distributionTime: (await target.distributionTime(token)).toString(),
          rewardPerSec: (await target.rewardPerSec(token)).toString(),
          lastRewardTime: (await target.lastRewardTime(token)).toString(),
          rewardBalanceLast: (await target.rewardBalanceLast(token)).toString(),
        });
      }
      return Object.assign(state, {
        rewards: rewards,
        rewardPool: await target.rewardPool(),
        strategist: await target.strategist(),
        sell: await target.sell(),
        pausedInvesting: await target.pausedInvesting(),
        minPosition: (await target.minPosition()).toString(),
      });
    }

    // Underlying-side ProfitLogInReward logs with a non-zero profit: the fee being paid out.
    function feePayments(tx) {
      return logsOf(tx, strategy.address, PROFIT_LOG)
        .filter(log => log.topics[1] == pad(underlying.address) && word(log, 0).gt(0));
    }

    // fToken shares minted to the strategy in `tx`: what it supplied to Fluid.
    async function minted(tx) {
      if (tx === null) return new BigNumber(0);
      return transferred(tx, await strategy.fToken(), ZERO_ADDRESS, strategy.address);
    }

    // Moves a deposit into the strategy with a hard work. The USDC and ETH vaults already ran one in the
    // deposit itself (and a second one would pay a fee that is still owed, which is not what is checked).
    async function hardWorkUnlessTheDepositDidIt() {
      if (hardWorksOnDepositAndWithdraw) return null;
      return await controller.doHardWork(vault.address, { from: governance });
    }

    // Every holder of the vault: the real ones at the pinned block and the two farmers.
    function allHolders() {
      return config.holders.concat([farmer1, farmer2]);
    }

    async function sharesOf(holders) {
      let total = new BigNumber(0);
      for (const holder of holders) {
        total = total.plus(await bn(vault.balanceOf(holder)));
      }
      return total;
    }

    // Deposits `amount` for `farmer` and returns the deposit transaction.
    async function depositFrom(farmer, amount) {
      await underlying.approve(vault.address, new BigNumber(amount).toFixed(), { from: farmer });
      return await vault.deposit(new BigNumber(amount).toFixed(), farmer, { from: farmer });
    }

    // What stays in Fluid can still be taken out: nothing, or at least Fluid's minimum. So governance can
    // still empty the strategy, with vault.withdrawAll() and with an emergency exit. Both are undone again.
    async function expectPositionCanBeEmptied() {
      const position = await bn(strategy.currentBalance());
      assert.equal(position.eq(0) || position.gte(fluidMin), true, "Fluid position left below the minimum: " + position.toFixed());
      let snapshot = await takeSnapshot();
      try {
        await vault.withdrawAll({ from: governance });
        Utils.assertBNEq(await strategy.currentBalance(), 0);
      } finally {
        await snapshot.restore();
      }
      snapshot = await takeSnapshot();
      try {
        await strategy.emergencyExit({ from: governance });
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        assert.equal(await strategy.pausedInvesting(), true);
        await strategy.continueInvesting({ from: governance });
        assert.equal(await strategy.pausedInvesting(), false);
      } finally {
        await snapshot.restore();
      }
    }

    // `holder` withdraws all its shares and gets their value, up to rounding. On the vaults that hard
    // work on withdraw, the value also grows by the interest that this hard work books, up to 0.1 %;
    // on the others the vault pays out what it read before the withdrawal, to the unit.
    // The last holder takes everything except the pending fee, and the checks after its exit say so.
    async function exitFully(holder) {
      const shares = await bn(vault.balanceOf(holder));
      const last = shares.eq(await bn(vault.totalSupply()));
      const value = await bn(vault.underlyingBalanceWithInvestmentForHolder(holder));
      const before = await bn(underlying.balanceOf(holder));
      const tx = await vault.withdraw(shares.toFixed(), { from: holder });
      const received = (await bn(underlying.balanceOf(holder))).minus(before);
      console.log("holder", holder, last ? "(last)" : "", "value", value.toFixed(), "received", received.toFixed());
      Utils.assertBNGte(received.plus(3), value);
      if (!last) {
        const booked = hardWorksOnDepositAndWithdraw ? value.idiv(1000) : new BigNumber(0);
        Utils.assertBNGte(value.plus(booked).plus(3), received);
      }
      Utils.assertBNEq(await vault.balanceOf(holder), 0);
      return tx;
    }

    // After the last holder left: nothing is in the vault, nothing in Fluid, and the strategy keeps
    // exactly the fee it still owes.
    async function expectEmptyExceptTheFee() {
      Utils.assertBNEq(await vault.totalSupply(), 0);
      Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
      Utils.assertBNEq(await strategy.currentBalance(), 0);
      Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
      Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
    }

    // Deposits and withdraws everything again. Returns how much the farmer lost on the way.
    async function roundTripLoss() {
      const farmerOldBalance = await bn(underlying.balanceOf(farmer1));
      await depositVault(farmer1, underlying, vault, deposit.toFixed());
      // vaults that do not invest on deposit only move the funds on a hard work
      await controller.doHardWork(vault.address, { from: governance });
      await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
      return farmerOldBalance.minus(await bn(underlying.balanceOf(farmer1)));
    }

    before(async function() {
      governance = addresses.Governance;
      accounts = await web3.eth.getAccounts();
      farmer1 = accounts[1];
      farmer2 = accounts[2];

      const toImpersonate = [governance, config.underlyingWhale, addresses.ULOwner].concat(config.holders);
      if (config.holder) toImpersonate.push(config.holder);
      if (config.fluidWhale) toImpersonate.push(config.fluidWhale);
      await impersonates(toImpersonate);
      for (const account of toImpersonate) {
        await setBalance(account, "0x8AC7230489E80000"); // 10 ETH for gas
      }

      underlying = await IERC20.at(config.underlying);
      vault = await Vault.at(config.vault);
      controller = await IController.at(addresses.Controller);
      strategy = await config.strategyArtifact.at(await vault.strategy());
      stateBeforeUpgrade = await readState(strategy);
    });

    describe("Live strategy, before the upgrade", function() {
      it("hard work reverts with Fluid's OperateAmountTooSmall", async function() {
        await expectOperateAmountTooSmall(
          controller.doHardWork(vault.address, { from: governance }),
          "hard work"
        );
      });

      it("a holder's withdrawal reverts as well when the vault compounds on withdraw", async function() {
        if (!config.holder) {
          this.skip();
        }
        assert.equal(await vault.compoundOnWithdraw(), true);
        await expectOperateAmountTooSmall(
          vault.withdraw(config.holderShares, { from: config.holder }),
          "withdrawal"
        );
      });

      it("a withdrawal that needs less than the minimum from Fluid reverts", async function() {
        const idle = await bn(underlying.balanceOf(strategy.address));
        await expectOperateAmountTooSmall(
          strategy.withdrawToVault(idle.plus(fluidMin.div(2)).toFixed(), { from: governance }),
          "dust withdrawal"
        );
      });

      it("a full exit is broken while a fee is pending", async function() {
        if (config.liveFullExitReverts) {
          // this older implementation pays the fee out during the exit, which Fluid rejects as well
          await expectOperateAmountTooSmall(vault.withdrawAll({ from: governance }), "full exit");
          return;
        }
        // the exit itself goes through here, but it leaves the vault unusable
        const snapshot = await takeSnapshot();
        try {
          await writeSlot(strategy.address, PENDING_FEE_SLOT, fluidMin.div(2));
          await vault.withdrawAll({ from: governance });

          // everything went to the vault, the pending fee has nothing behind it anymore
          let message = null;
          try {
            await vault.getPricePerFullShare();
          } catch (e) {
            message = e.message;
          }
          assert.notEqual(message, null, "the share price was expected to revert");
          assert.equal(message.includes("0x11"), true, "reverted for a different reason: " + message);
        } finally {
          await snapshot.restore();
        }
      });
    });

    describe("Upgraded strategy", function() {
      before(async function() {
        [controller, vault, strategy] = await setupCoreProtocol({
          "existingVaultAddress": config.vault,
          "upgradeStrategy": true,
          "strategyArtifact": config.strategyArtifact,
          "strategyArtifactIsUpgradable": true,
          "underlying": underlying,
          "governance": governance,
          "ULOwner": addresses.ULOwner,
          "liquidation": config.liquidation,
          "uniV3Fee": config.uniV3Fee,
        });
        await underlying.transfer(farmer1, config.farmerBalance, { from: config.underlyingWhale });
        // farmer2 only ever holds small amounts
        await underlying.transfer(farmer2, fluidMin.times(100).toFixed(), { from: config.underlyingWhale });
      });

      it("keeps the strategy's storage across the upgrade", async function() {
        assert.deepEqual(await readState(strategy), stateBeforeUpgrade);
      });

      it("upgrading a second time leaves the reward configuration and storage alone", async function() {
        const snapshot = await takeSnapshot();
        try {
          const before = await readStateAndRewards(strategy);
          assert.equal(before.rewards.length, config.rewardTokens.length);
          for (let i = 0; i < config.rewardTokens.length; i++) {
            assert.equal(before.rewards[i].token.toLowerCase(), config.rewardTokens[i].toLowerCase());
          }
          // the same implementation once more, the way every upgrade goes
          const impl = await (await StrategyProxy.at(strategy.address)).implementation();
          const upgradable = await IUpgradeableStrategy.at(strategy.address);
          await upgradable.scheduleUpgrade(impl, { from: governance });
          await Utils.waitHours(13);
          await upgradable.upgrade({ from: governance });

          assert.deepEqual(await readStateAndRewards(strategy), before);
          assert.equal(await strategy.nextImplementation(), ZERO_ADDRESS);
          Utils.assertBNEq(await strategy.nextImplementationTimestamp(), 0);
        } finally {
          await snapshot.restore();
        }
      });

      it("hard work goes through with a fee below the Fluid minimum and keeps the fee pending", async function() {
        const fee = fluidMin.div(2);
        await setPendingFeeExactly(fee);
        const tx = await controller.doHardWork(vault.address, { from: governance });

        Utils.assertBNEq(await strategy.pendingFee(), fee);
        const skipped = logsOf(tx, strategy.address, "FeeRedeemSkipped(uint256)");
        assert.equal(skipped.length, 1);
        Utils.assertBNEq(word(skipped[0], 0), fee);
      });

      it("a fee one unit below the minimum stays pending, a fee at the minimum is paid out", async function() {
        const justBelow = fluidMin.minus(1);
        await setPendingFeeExactly(justBelow);
        let tx = await controller.doHardWork(vault.address, { from: governance });
        Utils.assertBNEq(await strategy.pendingFee(), justBelow);
        assert.equal(logsOf(tx, strategy.address, "FeeRedeemSkipped(uint256)").length, 1);

        await setPendingFeeExactly(fluidMin);
        const suppliedBefore = await bn(strategy.currentBalance());
        const idleBefore = await bn(underlying.balanceOf(strategy.address));
        tx = await controller.doHardWork(vault.address, { from: governance });

        Utils.assertBNEq(await strategy.pendingFee(), 0);
        assert.equal(logsOf(tx, strategy.address, "FeeRedeemSkipped(uint256)").length, 0);

        // the profit that the fee stands for was reported to the reward forwarder...
        const profit = fluidMin
          .times(await bn(strategy.feeDenominator()))
          .idiv(await bn(strategy.totalFeeNumerator()));
        const notified = logsOf(tx, strategy.address, "ProfitLogInReward(address,uint256,uint256,uint256)")
          .filter(log => word(log, 0).gt(0));
        assert.equal(notified.length, 1);
        Utils.assertBNEq(word(notified[0], 0), profit);

        // ...and the fee left the strategy: the Fluid position is smaller by the fee (interest of
        // the few seconds in between aside) and nothing of it stayed behind as idle balance
        const redeemed = suppliedBefore.minus(await bn(strategy.currentBalance()));
        Utils.assertBNGte(redeemed, fluidMin.times(9).div(10));
        Utils.assertBNGte(fluidMin.plus(2), redeemed);
        Utils.assertBNGte(idleBefore.plus(3), await underlying.balanceOf(strategy.address));
      });

      it("dust sent to the strategy does not block the hard work and stays accounted for", async function() {
        await setPendingFee(0);
        const idleBefore = await bn(underlying.balanceOf(strategy.address));
        const investedBefore = await bn(strategy.investedUnderlyingBalance());
        await underlying.transfer(strategy.address, config.dust, { from: farmer1 });

        const tx = await controller.doHardWork(vault.address, { from: governance });

        const idleAfter = await bn(underlying.balanceOf(strategy.address));
        const investedAfter = await bn(strategy.investedUnderlyingBalance());
        Utils.assertBNEq(idleAfter, idleBefore.plus(config.dust));
        Utils.assertBNGte(investedAfter, investedBefore.plus(config.dust));
        const skipped = logsOf(tx, strategy.address, "SupplySkipped(uint256)");
        assert.equal(skipped.length, 1);
        Utils.assertBNEq(word(skipped[0], 0), idleAfter);
      });

      it("a holder's deposit and withdrawal go through while a dust balance waits in the strategy", async function() {
        if (!hardWorksOnDepositAndWithdraw) {
          // only the vaults that run a hard work on every deposit and withdrawal meet the dust there
          this.skip();
        }
        const snapshot = await takeSnapshot();
        try {
          assert.equal(await vault.investOnDeposit(), true);
          assert.equal(await vault.compoundOnWithdraw(), true);
          const dust = await bn(underlying.balanceOf(strategy.address));
          Utils.assertBNGte(dust, config.dust);
          Utils.assertBNGt(fluidMin, dust);

          // the real holder withdraws: the hard work the vault runs first leaves the dust where it is
          const shares = new BigNumber(config.holderShares);
          const expected = (await bn(vault.underlyingBalanceWithInvestment()))
            .times(shares)
            .idiv(await bn(vault.totalSupply()));
          const holderBefore = await bn(underlying.balanceOf(config.holder));
          let tx = await vault.withdraw(shares.toFixed(), { from: config.holder });
          assert.equal(logsOf(tx, strategy.address, SUPPLY_SKIPPED).length, 1);
          const received = (await bn(underlying.balanceOf(config.holder))).minus(holderBefore);
          Utils.assertBNGte(received.plus(2), expected);
          Utils.assertBNGte(expected.plus(expected.idiv(1000)).plus(2), received);

          // a deposit below Fluid's minimum: the vault hands it to the strategy, where it waits, counted
          await setPendingFee(0);
          const idleBefore = await bn(underlying.balanceOf(strategy.address));
          const investedBefore = await bn(strategy.investedUnderlyingBalance());
          const farmerBefore = await bn(underlying.balanceOf(farmer1));
          tx = await depositFrom(farmer1, config.dust);
          assert.equal(logsOf(tx, strategy.address, SUPPLY_SKIPPED).length, 1);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), idleBefore.plus(config.dust));
          Utils.assertBNGte(await strategy.investedUnderlyingBalance(), investedBefore.plus(config.dust));
          // the depositor's shares are worth the deposit, up to rounding
          const value = await bn(vault.underlyingBalanceWithInvestmentForHolder(farmer1));
          Utils.assertBNGte(value.plus(2), config.dust);
          Utils.assertBNGte(new BigNumber(config.dust).plus(2), value);

          // a larger deposit takes everything that waits along into Fluid
          tx = await depositFrom(farmer1, deposit);
          assert.equal(logsOf(tx, strategy.address, SUPPLY_SKIPPED).length, 0);
          Utils.assertBNGt(await minted(tx), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);

          // and the depositor gets both deposits back
          await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
          const lost = farmerBefore.minus(await bn(underlying.balanceOf(farmer1)));
          console.log("farmer balance change over the dust deposit, the deposit and the withdrawal:", lost.negated().toFixed());
          Utils.assertBNGt(deposit.div(100000), lost);
        } finally {
          await snapshot.restore();
        }
      });

      it("a withdrawal that needs less than the minimum from Fluid goes through", async function() {
        await setPendingFee(0);
        const idle = await bn(underlying.balanceOf(strategy.address));
        const amount = idle.plus(fluidMin.div(2));
        const vaultBefore = await bn(underlying.balanceOf(vault.address));
        const investedBefore = await bn(strategy.investedUnderlyingBalance());

        await strategy.withdrawToVault(amount.toFixed(), { from: governance });

        // the vault got exactly what it asked for
        Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
        // everything else went back into Fluid and is still accounted for, up to rounding
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
        const investedAfter = await bn(strategy.investedUnderlyingBalance());
        Utils.assertBNGte(investedAfter, investedBefore.minus(amount).minus(3));
        Utils.assertBNGte(investedBefore.minus(amount).plus(investedBefore.idiv(10000)), investedAfter);
      });

      it("that withdrawal leaves a pending fee backed, also when more is asked for than there is", async function() {
        const snapshot = await takeSnapshot();
        try {
          // with a pending fee, the vault still gets exactly what it asked for
          await setPendingFee(fluidMin.times(50));
          let idle = await bn(underlying.balanceOf(strategy.address));
          let amount = idle.plus(fluidMin.div(2));
          let vaultBefore = await bn(underlying.balanceOf(vault.address));
          await strategy.withdrawToVault(amount.toFixed(), { from: governance });
          Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
          Utils.assertBNGte(await strategy.investedUnderlyingBalance(), fluidMin);

          // asking for more than the whole position: the vault gets everything except the fee
          await setPendingFee(fluidMin.times(50));
          idle = await bn(underlying.balanceOf(strategy.address));
          const investedBefore = await bn(strategy.investedUnderlyingBalance());
          vaultBefore = await bn(underlying.balanceOf(vault.address));
          amount = idle.plus(await bn(strategy.currentBalance())).plus(1000);
          await strategy.withdrawToVault(amount.toFixed(), { from: governance });

          const received = (await bn(underlying.balanceOf(vault.address))).minus(vaultBefore);
          Utils.assertBNGte(received, investedBefore.minus(3));
          Utils.assertBNGte(investedBefore.plus(investedBefore.idiv(10000)), received);
          // what backs the fee stayed in the strategy (it went back into Fluid), up to rounding
          const fee = await bn(strategy.pendingFee());
          Utils.assertBNGte(fee, fluidMin.times(50));
          const held = (await bn(underlying.balanceOf(strategy.address))).plus(await bn(strategy.currentBalance()));
          Utils.assertBNGte(held, fee.minus(3));
          Utils.assertBNGte(fluidMin, await strategy.investedUnderlyingBalance());
          // and the vault still prices its shares
          await vault.getPricePerFullShare();
        } finally {
          await snapshot.restore();
        }
      });

      it("a withdrawal that would leave less than minPosition() in Fluid takes everything out, and the rest waits in the strategy until it can be supplied", async function() {
        const minPosition = await bn(strategy.minPosition());
        // the wrapper keeps the margin it documents: twice Fluid's minimum
        Utils.assertBNEq(minPosition, fluidMin.times(2));
        // what the withdrawal leaves: exactly Fluid's minimum, between it and minPosition(), above minPosition()
        for (const left of [fluidMin, fluidMin.times(3).idiv(2), fluidMin.times(3)]) {
          const snapshot = await takeSnapshot();
          try {
            await setPendingFee(0);
            const idle = await bn(underlying.balanceOf(strategy.address));
            const amount = idle.plus(await bn(strategy.currentBalance())).minus(left);
            const vaultBefore = await bn(underlying.balanceOf(vault.address));

            await nextBlockRightAway();
            const tx = await strategy.withdrawToVault(amount.toFixed(), { from: governance });

            // the vault got exactly what it asked for, and nothing went back into Fluid
            Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
            Utils.assertBNEq(await minted(tx), 0);
            console.log("asked to leave", left.toFixed(), "Fluid position", (await bn(strategy.currentBalance())).toFixed(),
              "waiting in the strategy", (await bn(underlying.balanceOf(strategy.address))).toFixed());
            if (left.gte(minPosition)) {
              // a partial withdrawal: the rest never left Fluid
              Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
              Utils.assertBNGte(await strategy.currentBalance(), minPosition.minus(2));
              await expectPositionCanBeEmptied();
              continue;
            }
            // everything was taken out, the rest stays in the strategy and is still counted
            Utils.assertBNEq(await strategy.currentBalance(), 0);
            const waiting = await bn(underlying.balanceOf(strategy.address));
            // (what was asked to be left, plus the interest of the one second in between)
            Utils.assertBNGte(waiting.plus(2), left);
            Utils.assertBNGt(minPosition, waiting);
            Utils.assertBNEq(await strategy.investedUnderlyingBalance(), waiting.minus(await bn(strategy.pendingFee())));
            await expectPositionCanBeEmptied();

            // a hard work leaves it there: supplied on its own it would make a position below minPosition()
            let hardWork = await strategy.doHardWork({ from: governance });
            Utils.assertBNEq(await minted(hardWork), 0);
            assert.equal(logsOf(hardWork, strategy.address, SUPPLY_SKIPPED).length, 0);
            Utils.assertBNEq(await underlying.balanceOf(strategy.address), waiting);
            await expectPositionCanBeEmptied();

            // once enough has come in, all of it is supplied
            const more = minPosition.minus(waiting);
            await underlying.transfer(strategy.address, more.toFixed(), { from: farmer1 });
            hardWork = await strategy.doHardWork({ from: governance });
            Utils.assertBNGt(await minted(hardWork), 0);
            Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
            Utils.assertBNGte(await strategy.currentBalance(), minPosition.minus(2));
            await expectPositionCanBeEmptied();
          } finally {
            await snapshot.restore();
          }
        }
      });

      it("while investing is paused, withdrawToVault goes through and leaves the rest in the strategy, and a hard work after continueInvesting supplies it", async function() {
        // After an emergency exit the strategy holds no Fluid position of its own. Here fToken shares
        // are supplied on its behalf, so that the withdrawal has to take them out of Fluid.
        const snapshot = await takeSnapshot();
        try {
          await strategy.emergencyExit({ from: governance });
          assert.equal(await strategy.pausedInvesting(), true);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          const fToken = await IERC4626.at(await strategy.fToken());
          const supplied = fluidMin.times(5);
          await underlying.approve(fToken.address, supplied.toFixed(), { from: farmer1 });
          await fToken.deposit(supplied.toFixed(), strategy.address, { from: farmer1 });
          await setPendingFee(0);
          const idle = await bn(underlying.balanceOf(strategy.address));
          // leaves Fluid's minimum, less than minPosition(), so everything is taken out
          const amount = idle.plus(await bn(strategy.currentBalance())).minus(fluidMin);
          const vaultBefore = await bn(underlying.balanceOf(vault.address));
          const priceBefore = await bn(vault.getPricePerFullShare());

          const tx = await strategy.withdrawToVault(amount.toFixed(), { from: governance });

          // the vault got exactly what it asked for, the rest stays in the strategy, counted
          Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
          Utils.assertBNEq(await minted(tx), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          const waiting = await bn(underlying.balanceOf(strategy.address));
          Utils.assertBNGte(waiting, fluidMin);
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), waiting.minus(await bn(strategy.pendingFee())));
          assert.equal(await strategy.pausedInvesting(), true);
          Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

          // investing again: the next hard work supplies everything, what waited in the strategy included
          await strategy.continueInvesting({ from: governance });
          const hardWork = await controller.doHardWork(vault.address, { from: governance });
          Utils.assertBNGt(await minted(hardWork), 0);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          Utils.assertBNGte(await strategy.currentBalance(), amount.plus(waiting).minus(3));
          Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);
          await expectPositionCanBeEmptied();
        } finally {
          await snapshot.restore();
        }
      });

      it("deposits and withdrawals work while the fee sits below the minimum", async function() {
        const fee = fluidMin.div(2);
        await setPendingFee(fee);
        const farmerOldBalance = await bn(underlying.balanceOf(farmer1));

        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        // vaults that do not invest on deposit only move the funds on a hard work
        await controller.doHardWork(vault.address, { from: governance });

        // the deposit is above the minimum, so all of it went to Fluid
        Utils.assertBNGt(new BigNumber(config.dust), await underlying.balanceOf(strategy.address));

        await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
        const farmerNewBalance = await bn(underlying.balanceOf(farmer1));

        // the farmer gets the deposit back, up to rounding: a deposit must never be charged as profit
        const lost = farmerOldBalance.minus(farmerNewBalance);
        console.log("farmer balance change over deposit + withdraw:", lost.negated().toFixed());
        Utils.assertBNGt(deposit.div(100000), lost);
        // the fee stayed pending all the way through
        const pending = await bn(strategy.pendingFee());
        Utils.assertBNGte(pending, fee);
        Utils.assertBNGt(fluidMin, pending);
      });

      it("a full exit while a fee is pending keeps the fee backed, and the fee is paid once later", async function() {
        const profitLog = "ProfitLogInReward(address,uint256,uint256,uint256)";
        await setPendingFee(fluidMin.times(3));
        const fee = await bn(strategy.pendingFee());
        const priceBefore = await bn(vault.getPricePerFullShare());

        await vault.withdrawAll({ from: governance });

        // the strategy holds back exactly the fee it still owes, the rest is in the vault
        Utils.assertBNEq(await strategy.pendingFee(), fee);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), fee);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        // the next hard work puts everything back to work. Nothing is in Fluid yet when it looks at
        // the fee, so the fee is still owed after it
        let tx = await controller.doHardWork(vault.address, { from: governance });
        assert.equal(logsOf(tx, strategy.address, "FeeRedeemSkipped(uint256)").length, 1);
        assert.equal(logsOf(tx, strategy.address, profitLog).filter(log => word(log, 0).gt(0)).length, 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        Utils.assertBNGte(await strategy.pendingFee(), fee);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        // the hard work after that pays it out, once
        tx = await controller.doHardWork(vault.address, { from: governance });
        assert.equal(logsOf(tx, strategy.address, "FeeRedeemSkipped(uint256)").length, 0);
        assert.equal(logsOf(tx, strategy.address, profitLog).filter(log => word(log, 0).gt(0)).length, 1);
        Utils.assertBNGt(fluidMin, await strategy.pendingFee());
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        const lost = await roundTripLoss();
        console.log("farmer balance change over deposit + withdraw after the full exit:", lost.negated().toFixed());
        Utils.assertBNGt(deposit.div(100000), lost);
      });

      it("a fee larger than what the strategy holds does not break the vault", async function() {
        const snapshot = await takeSnapshot();
        try {
          await setPendingFee(fluidMin.div(2));
          await vault.withdrawAll({ from: governance });
          const held = await bn(underlying.balanceOf(strategy.address));
          const inVault = await bn(underlying.balanceOf(vault.address));

          // one unit more is owed than the strategy has: a plain subtraction would revert here
          await writeSlot(strategy.address, PENDING_FEE_SLOT, held.plus(1));
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
          await vault.getPricePerFullShare();

          // another full exit goes through and has nothing to hand over
          await vault.withdrawAll({ from: governance });
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), held);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), inVault);
        } finally {
          await snapshot.restore();
        }
      });

      it("hard works keep going through over time and the share price does not decrease", async function() {
        const farmerOldBalance = await bn(underlying.balanceOf(farmer1));
        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        await setPendingFee(fluidMin.div(2));
        const hours = 12;
        let sawPending = false;
        let sawCollected = false;
        for (let i = 0; i < hours; i++) {
          if (config.fluidWhale && i % 4 == 0) {
            const fluidToken = await IERC20.at(config.fluid);
            await fluidToken.transfer(strategy.address, new BigNumber(10e18).toFixed(), { from: config.fluidWhale });
          }
          const pendingBefore = await bn(strategy.pendingFee());
          const oldSharePrice = await bn(vault.getPricePerFullShare());
          await controller.doHardWork(vault.address, { from: governance });
          const newSharePrice = await bn(vault.getPricePerFullShare());
          const pendingAfter = await bn(strategy.pendingFee());

          if (pendingAfter.gt(1000)) sawPending = true;
          if (pendingAfter.lt(pendingBefore)) sawCollected = true;
          console.log(
            "loop", i,
            "share price", oldSharePrice.toFixed(), "->", newSharePrice.toFixed(),
            "pending fee", pendingBefore.toFixed(), "->", pendingAfter.toFixed()
          );
          Utils.assertBNGte(newSharePrice, oldSharePrice);

          await Utils.waitHours(2);
        }
        // the fee was carried over at least once and paid out at least once on the way
        assert.equal(sawPending, true, "the fee never stayed pending");
        assert.equal(sawCollected, true, "the fee was never paid out");

        // the last hard work was two hours ago: this withdrawal meets interest that has no fee booked yet
        const shares = await bn(vault.balanceOf(farmer1));
        let askedFromStrategy = null;
        if (config.noHardWorkOnWithdraw) {
          // without a hard work in between, the vault asks the strategy for exactly this much
          askedFromStrategy = (await bn(vault.underlyingBalanceWithInvestment()))
            .times(shares)
            .idiv(await bn(vault.totalSupply()))
            .minus(await bn(vault.underlyingBalanceInVault()));
        }
        const withdrawal = await vault.withdraw(shares.toFixed(), { from: farmer1 });
        if (askedFromStrategy) {
          // and the strategy hands over all of it: its own limit never cuts into what the vault asks for
          const pad = address => "0x" + address.slice(2).toLowerCase().padStart(64, "0");
          const fromStrategy = logsOf(withdrawal, underlying.address, "Transfer(address,address,uint256)")
            .filter(log => log.topics[1] == pad(strategy.address) && log.topics[2] == pad(vault.address))
            .reduce((sum, log) => sum.plus(word(log, 0)), new BigNumber(0));
          Utils.assertBNGt(askedFromStrategy, 0);
          Utils.assertBNEq(fromStrategy, askedFromStrategy);
        }
        const lost = farmerOldBalance.minus(await bn(underlying.balanceOf(farmer1)));
        console.log("farmer balance change over the whole period:", lost.negated().toFixed());
        Utils.assertBNGt(1, lost);
        const priceBeforeExit = await bn(vault.getPricePerFullShare());
        await strategy.withdrawAllToVault({ from: governance }); // making sure can withdraw all for a next switch
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBeforeExit);
      });

      // Every holder of the vault leaves, then a large and a tiny holder come in and leave again, the large
      // one first, with `feeSet` pending in between.
      async function everyHolderLeaves(feeSet) {
        // the wrapper keeps the margin it documents: twice Fluid's minimum
        Utils.assertBNEq(await strategy.minPosition(), fluidMin.times(2));
        // the previous test left everything in the vault: put it back to work first
        await controller.doHardWork(vault.address, { from: governance });

        const holders = allHolders();
        Utils.assertBNEq(await sharesOf(holders), await vault.totalSupply());
        for (const holder of holders) {
          if ((await bn(vault.balanceOf(holder))).gt(0)) {
            await exitFully(holder);
          }
        }
        // the last of them left through withdrawAllToVault
        await expectEmptyExceptTheFee();

        // a large holder and a tiny one are left
        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        await depositVault(farmer2, underlying, vault, config.tinyDeposit);
        await controller.doHardWork(vault.address, { from: governance });
        await setPendingFee(feeSet);

        // the large holder leaves: the vault asks the strategy for almost everything
        let askedFromStrategy = null;
        if (!hardWorksOnDepositAndWithdraw) {
          // without a hard work in between, the vault asks the strategy for exactly this much
          askedFromStrategy = (await bn(vault.underlyingBalanceWithInvestment()))
            .times(await bn(vault.balanceOf(farmer1)))
            .idiv(await bn(vault.totalSupply()))
            .minus(await bn(vault.underlyingBalanceInVault()));
        }
        const tx = await exitFully(farmer1);
        if (askedFromStrategy) {
          // and the strategy hands over all of it
          Utils.assertBNGt(askedFromStrategy, 0);
          Utils.assertBNEq(transferred(tx, underlying.address, strategy.address, vault.address), askedFromStrategy);
        }

        // the strategy did not leave a Fluid position that nobody could take out anymore
        await expectPositionCanBeEmptied();

        // the last holder leaves, through withdrawAllToVault
        Utils.assertBNEq(await vault.balanceOf(farmer2), await vault.totalSupply());
        await exitFully(farmer2);

        // nothing is left in the vault, the strategy keeps only what backs the fee
        await expectEmptyExceptTheFee();
        Utils.assertBNGte(await strategy.pendingFee(), feeSet);

        // the strategy can still be emptied for a next switch
        await strategy.withdrawAllToVault({ from: governance });
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
      }

      it("every holder can leave, and the last holder gets everything out, with no fee pending", async function() {
        const snapshot = await takeSnapshot();
        try {
          await everyHolderLeaves(new BigNumber(0));
        } finally {
          await snapshot.restore();
        }
      });

      it("every holder can leave, and the last holder gets everything out, with a fee pending", async function() {
        // a fee that a hard work leaves pending is below the minimum: one at or above it is paid out. A fee
        // at or above the minimum that a withdrawal books on the way is covered further below.
        const snapshot = await takeSnapshot();
        try {
          await everyHolderLeaves(fluidMin.div(2));
        } finally {
          await snapshot.restore();
        }
      });

      it("the last holder can leave completely", async function() {
        // the previous tests left everything in the vault: put it back to work first
        await controller.doHardWork(vault.address, { from: governance });
        const holders = allHolders();
        // these are all the holders
        Utils.assertBNEq(await sharesOf(holders), await vault.totalSupply());
        for (const holder of holders) {
          if ((await bn(vault.balanceOf(holder))).gt(0)) {
            await exitFully(holder);
          }
        }
        // everything left Fluid; what the strategy still holds is exactly the fee it owes
        await expectEmptyExceptTheFee();
        console.log("pending fee left in the empty strategy:", (await bn(strategy.pendingFee())).toFixed());
      });

      // The tests below start from the empty vault that the test above leaves.

      it("with a fee at or above the minimum booked by a withdrawal, the large holder and then the last holder can leave", async function() {
        // No storage writes: a day of interest, booked by a small withdrawal, then the large holder leaves.
        const snapshot = await takeSnapshot();
        try {
          Utils.assertBNEq(await vault.totalSupply(), 0);
          await depositVault(farmer1, underlying, vault, deposit.toFixed());
          await depositVault(farmer2, underlying, vault, config.tinyDeposit);
          await controller.doHardWork(vault.address, { from: governance });
          await Utils.waitHours(24);
          const small = await vault.withdraw((await bn(vault.balanceOf(farmer1))).idiv(1000).toFixed(), { from: farmer1 });
          if (hardWorksOnDepositAndWithdraw) {
            // the hard work the vault runs on withdraw booked the fee on the day's interest, more than the
            // margin kept in Fluid, and paid it out right away
            const paid = feePayments(small);
            assert.equal(paid.length, 1);
            Utils.assertBNGte(
              word(paid[0], 0).times(await bn(strategy.totalFeeNumerator())).idiv(await bn(strategy.feeDenominator())),
              await strategy.minPosition()
            );
            Utils.assertBNGt(fluidMin, await strategy.pendingFee());
          } else {
            // the withdrawal booked the fee on the day's interest, more than the margin kept in Fluid. What
            // stays in Fluid once the large holder left is that fee and the tiny holder's part: paying out
            // only the fee would leave the tiny holder's part in Fluid, below the minimum.
            Utils.assertBNGte(await strategy.pendingFee(), await strategy.minPosition());
          }
          console.log("pending fee after the small withdrawal:", (await bn(strategy.pendingFee())).toFixed());

          await exitFully(farmer1);
          await expectPositionCanBeEmptied();

          // the last holder can leave right away, through withdrawAllToVault, which keeps the fee back
          const rightAway = await takeSnapshot();
          try {
            Utils.assertBNEq(await vault.balanceOf(farmer2), await vault.totalSupply());
            await exitFully(farmer2);
            await expectEmptyExceptTheFee();
          } finally {
            await rightAway.restore();
          }

          // The next hard work pays a fee that is still owed, once. Where the vault's own hard work paid
          // it during the withdrawals above, what is owed by now is below Fluid's minimum: that is either
          // left pending or paid along with the whole position, and never twice.
          const feeOwed = await bn(strategy.pendingFee());
          const tx = await controller.doHardWork(vault.address, { from: governance });
          const paidLater = feePayments(tx);
          if (feeOwed.gte(fluidMin)) {
            assert.equal(paidLater.length, 1);
          }
          assert.equal(paidLater.length <= 1, true);
          if (paidLater.length == 1) {
            Utils.assertBNEq(await strategy.pendingFee(), 0);
          } else {
            Utils.assertBNGte(await strategy.pendingFee(), feeOwed);
          }
          await expectPositionCanBeEmptied();

          // the last holder leaves, through withdrawAllToVault
          Utils.assertBNEq(await vault.balanceOf(farmer2), await vault.totalSupply());
          await exitFully(farmer2);
          await expectEmptyExceptTheFee();
        } finally {
          await snapshot.restore();
        }
      });

      it("a hard work with a fee larger than everything the strategy holds pays what is there and carries on", async function() {
        const snapshot = await takeSnapshot();
        try {
          Utils.assertBNEq(await vault.totalSupply(), 0);
          await depositVault(farmer1, underlying, vault, fluidMin.times(3).toFixed());
          await controller.doHardWork(vault.address, { from: governance });
          const position = await bn(strategy.currentBalance());
          Utils.assertBNGte(position, fluidMin.times(3).minus(2));
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          await setPendingFeeExactly(position.times(3));

          let tx = await controller.doHardWork(vault.address, { from: governance });

          // the whole position was taken out and went to the fee, what could not be paid stays pending
          const paid = feePayments(tx);
          assert.equal(paid.length, 1);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNGte(new BigNumber(5), await underlying.balanceOf(strategy.address));
          Utils.assertBNGt(await strategy.pendingFee(), position);
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
          await vault.getPricePerFullShare();

          // the next hard work finds nothing to redeem and leaves the rest of the fee pending
          const pending = await bn(strategy.pendingFee());
          tx = await controller.doHardWork(vault.address, { from: governance });
          assert.equal(feePayments(tx).length, 0);
          const skipped = logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED);
          assert.equal(skipped.length, 1);
          Utils.assertBNEq(word(skipped[0], 0), pending);
          Utils.assertBNEq(await strategy.pendingFee(), pending);

          // the holder can still leave, with what is left
          await exitFully(farmer1);
          Utils.assertBNEq(await vault.totalSupply(), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
        } finally {
          await snapshot.restore();
        }
      });

      it("when paying the fee alone would leave less than minPosition() in Fluid, the whole position is taken out, the fee is paid once and the rest waits until it can be supplied", async function() {
        const snapshot = await takeSnapshot();
        try {
          Utils.assertBNEq(await vault.totalSupply(), 0);
          await depositVault(farmer1, underlying, vault, fluidMin.times(3).toFixed());
          await controller.doHardWork(vault.address, { from: governance });
          const position = await bn(strategy.currentBalance());
          Utils.assertBNGte(position, fluidMin.times(3).minus(2));
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          // Fluid would let this fee out on its own, but that would leave half of Fluid's minimum behind
          const fee = position.minus(fluidMin.div(2));
          Utils.assertBNGte(fee, fluidMin);
          await setPendingFeeExactly(fee);

          await nextBlockRightAway();
          let tx = await controller.doHardWork(vault.address, { from: governance });

          // the fee was paid, once and in full
          assert.equal(logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED).length, 0);
          const paid = feePayments(tx);
          assert.equal(paid.length, 1);
          Utils.assertBNEq(word(paid[0], 0), fee.times(await bn(strategy.feeDenominator())).idiv(await bn(strategy.totalFeeNumerator())));
          Utils.assertBNEq(await strategy.pendingFee(), 0);
          // nothing is left in Fluid, the rest waits in the strategy, counted
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNEq(await minted(tx), 0);
          const waiting = await bn(underlying.balanceOf(strategy.address));
          // (what is left after the fee, up to rounding, plus the interest the position earned since it was
          // read: well below a millionth of it)
          Utils.assertBNGte(waiting.plus(3), fluidMin.div(2));
          Utils.assertBNGte(fluidMin.div(2).plus(position.idiv(1000000)).plus(3), waiting);
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), waiting);
          await expectPositionCanBeEmptied();

          // the next hard work pays nothing again and leaves the rest where it is
          tx = await controller.doHardWork(vault.address, { from: governance });
          assert.equal(feePayments(tx).length, 0);
          Utils.assertBNEq(await minted(tx), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), waiting);

          // once enough has come in, all of it is supplied
          await depositVault(farmer1, underlying, vault, fluidMin.times(2).toFixed());
          tx = await controller.doHardWork(vault.address, { from: governance });
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          Utils.assertBNGte(await strategy.currentBalance(), waiting.plus(fluidMin.times(2)).minus(2));
          await expectPositionCanBeEmptied();

          // the holder leaves, through withdrawAllToVault
          await exitFully(farmer1);
          await expectEmptyExceptTheFee();
        } finally {
          await snapshot.restore();
        }
      });

      it("a supply that would make a Fluid position below minPosition() waits in the strategy, counted, until more comes in", async function() {
        // Fluid rounds a new position down: exactly its minimum supplied to an empty position makes a
        // position just below the minimum, which could not be taken out anymore
        const snapshot = await takeSnapshot();
        try {
          Utils.assertBNEq(await vault.totalSupply(), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          const idle = await bn(underlying.balanceOf(strategy.address));
          Utils.assertBNGt(fluidMin, idle);
          let tx = await depositFrom(farmer2, fluidMin.minus(idle));
          let hardWork = await hardWorkUnlessTheDepositDidIt();

          // nothing was supplied, and all of it is still counted
          Utils.assertBNEq(await minted(tx), 0);
          Utils.assertBNEq(await minted(hardWork), 0);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), fluidMin);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), fluidMin.minus(await bn(strategy.pendingFee())));
          await expectPositionCanBeEmptied();

          // once there is enough, all of it is supplied
          tx = await depositFrom(farmer1, fluidMin);
          hardWork = await hardWorkUnlessTheDepositDidIt();
          Utils.assertBNGt((await minted(tx)).plus(await minted(hardWork)), 0);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          Utils.assertBNGte(await strategy.currentBalance(), fluidMin.times(2).minus(2));
          await expectPositionCanBeEmptied();

          // both leave, the last one through withdrawAllToVault
          await exitFully(farmer2);
          await expectPositionCanBeEmptied();
          await exitFully(farmer1);
          await expectEmptyExceptTheFee();
        } finally {
          await snapshot.restore();
        }
      });
    });
  });
}

module.exports = {
  runMinOperateSuite,
};
