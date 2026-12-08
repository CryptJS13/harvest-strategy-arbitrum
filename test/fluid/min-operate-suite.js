// Shared suite for the Fluid "minimum operate amount" upgrade tests.
//
// Since Fluid's Liquidity layer upgrade of 2026-12-07 (Arbitrum block 531228184) every supply or
// withdraw below a per-token minimum reverts with FluidLiquidityError(11024), OperateAmountTooSmall.
// The minimum is 1e4 for USDC and USDT and 1e12 wei for ETH at the block these tests are pinned to.
//
// Each asset has its own thin test file that calls runMinOperateSuite with its addresses.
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
} = require("@nomicfoundation/hardhat-network-helpers");

const addresses = require("../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("IERC20");
const Vault = artifacts.require("VaultV2");
const IController = artifacts.require("IController");

// eip1967.strategyStorage.pendingFee and eip1967.strategyStorage.storedSupplied
const PENDING_FEE_SLOT = "0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97";
const STORED_SUPPLIED_SLOT = "0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2";
// the rewardTokens array (its length) sits in the first regular slot after Initializable
const REWARD_TOKENS_SLOT = 1;

// FluidLiquidityError(uint256) selector and the OperateAmountTooSmall code (11024 = 0x2b10)
const FLUID_LIQUIDITY_ERROR = "dcab82e2";
const OPERATE_AMOUNT_TOO_SMALL = "2b10";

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

function runMinOperateSuite(config) {
  describe(config.name, function() {
    let accounts;
    let underlying;
    let governance;
    let farmer1;
    let controller;
    let vault;
    let strategy;
    let stateBeforeUpgrade;

    const fluidMin = new BigNumber(config.fluidMin);
    const deposit = new BigNumber(config.depositAmount);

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

      const toImpersonate = [governance, config.underlyingWhale, addresses.ULOwner];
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
      });

      it("keeps the strategy's storage across the upgrade", async function() {
        assert.deepEqual(await readState(strategy), stateBeforeUpgrade);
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
    });
  });
}

module.exports = {
  runMinOperateSuite,
};
