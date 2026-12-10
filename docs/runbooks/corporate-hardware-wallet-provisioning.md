# Corporate hardware wallet provisioning

Audience: Cotsel governance administrators, the custody reviewer and Security.
Scope: Verify a company Trezor Safe 3, connect it to Cotsel Dash through MetaMask
Extension and operate it for governance signing.
Outcome: A verified device, a verified public address in the restricted custody
record, and a tested Dash connection. No transaction is sent.

The custody policy, role model and address inventory are in
[corporate hardware wallet custody](../readiness/corporate-hardware-wallet-custody.md).

## Prerequisites

Before you start, make sure that these conditions are true:

- The Account Owner and Security designated the restricted custody record.
- The restricted custody record contains your appointment and the asset ID of your device.
- A custody reviewer is assigned. The reviewer does not hold an administrator signing role.
- You have an approved workstation and a dedicated corporate browser profile.

Do not record recovery words, shares, PINs, passphrases, private keys or images of
them. Stop screen sharing and recording before you handle a secret.

## Verify an initialized device

Do these steps alone on the approved workstation. The custody reviewer verifies only
public information.

1. Find the asset ID on your Trezor Safe 3.
2. Compare the asset ID with your entry in the restricted custody record.
3. Open [official Trezor Suite](https://trezor.io/start).
4. Connect the device.
5. Record the authenticity result in the restricted custody record.
6. Record the firmware version in the restricted custody record.
7. Compare the firmware version with the approved firmware baseline.
8. If the firmware is not approved, stop and tell Security.
9. Open **Settings → Device → Wallet backup → Check backup**.
10. Follow the prompts on the device screen.
11. Record the result and the date in the restricted custody record.
12. If the backup check fails, stop and tell Security.
13. Open the existing EVM account.
14. Record the full public address and the derivation path.
15. Compare the derivation path with the expected path, `m/44'/60'/0'/0/0`.
16. Select **Receive → Verify**.
17. Compare the full address on the device screen with the restricted custody record.
18. Tell the custody reviewer the result.
19. Disconnect the device.

Keep the current device, account, PIN and recovery material. Do not reset the device.

References: [Safe 3 authenticity](https://trezor.io/guides/trezor-devices/trezor-safe-3/authenticate-trezor-safe-3),
[backup check](https://trezor.io/guides/backups-recovery/general-standards/check-backup-on-trezor-safe-3),
[address verification](https://trezor.io/guides/sending-receiving-staking-funds/sending-receiving/receive-crypto-in-trezor-suite)
and [derivation paths](https://docs.trezor.io/trezor-firmware/misc/coins-bip44-paths.html).

## Initialize a new device

Do this procedure only when the restricted custody record approves a new device.

1. Confirm receipt of the device with the Account Owner.
2. Follow the [official Safe 3 setup](https://trezor.io/guides/trezor-devices/trezor-safe-3/get-started-with-the-trezor-safe-3).
3. Make the backup in private.
4. Set the PIN in private.
5. Do the procedure in [Verify an initialized device](#verify-an-initialized-device).

### Recovery baseline

The intended backup is a 20-word SLIP39 single-share backup. Keep a valid existing
backup. Do not replace it only to change the word count.

- Keep the backup offline, physically secured and separate from the device.
- Use fire-resistant and water-resistant media when the loss of a paper backup is material.
- Do not add an optional passphrase unless Security approves a tested separate backup procedure.
- A multi-share design needs a tested threshold and independent share holders.
- No person can recover two independent administrator accounts.

References: [single-share backup](https://trezor.io/guides/backups-recovery/general-standards/single-share-backup-on-trezor),
[SLIP-0039](https://github.com/satoshilabs/slips/blob/master/slip-0039.md),
[passphrase](https://trezor.io/guides/backups-recovery/advanced-wallets/what-is-a-passphrase)
and [Safe 3 recovery](https://trezor.io/guides/backups-recovery/general-standards/recover-wallet-on-trezor-safe-3).

## Connect the device to MetaMask Extension

1. Open the dedicated corporate signing browser profile.
2. Install [MetaMask Extension](https://metamask.io/download/) from the official page.
3. Complete the extension onboarding.
4. Set a strong local extension password.
5. Connect the Trezor Safe 3.
6. In MetaMask, open **Add wallet → Connect a hardware wallet → Trezor**.
7. Approve the connection prompts on the device.
8. Select the verified derivation path.
9. Select the registered address.
10. Label the account with its role and environment.
11. Select Base Mainnet (8453) or Base Sepolia (84532), as the approved action requires.

Keep any software wallet from the onboarding unprivileged. The extension password is
not a backup of the device.

References: [MetaMask hardware wallets](https://support.metamask.com/more-web3/wallets/how-to-connect-a-trezor-or-ledger-hardware-wallet),
[Trezor with MetaMask](https://trezor.io/guides/third-party-wallet-apps/ethereum-evm-apps/connect-meta-mask-to-your-trezor)
and [clear signing](https://trezor.io/guides/sending-receiving-staking-funds/interacting-with-smart-contracts/clear-signing-on-trezor).

## Do the no-transaction connectivity check

1. Sign in to the approved Cotsel Dash origin.
2. Open a governance action.
3. Select **Connect registered hardware wallet**.
4. Compare the connected address with the restricted custody record.
5. Compare the selected network with the action.
6. If the address or network is different, stop and tell Security.
7. Switch to a different account in MetaMask.
8. Make sure that Dash clears the connection.
9. Disconnect the device.
10. Make sure that Dash read pages still load.
11. Close the session without opening a signing prompt.
12. Record the result in the restricted custody record.

## Sign a governance action

1. Open a new authenticated Dash session.
2. Make sure that your role, recent authentication and signer binding are current.
3. Compare the chain, contract and method with the approved action.
4. Compare the arguments, calldata, value, nonce and expiry with the review.
5. Connect the registered device.
6. Compare the device screen with the review.
7. If the device screen omits material intent, stop and withhold the action.
8. Approve the transaction on the device.
9. Wait for Dash to submit the transaction hash for verification.
10. Wait for a successful receipt and the required finality.
11. Record the action ID, proposal ID, hash and event in the action record.
12. Disconnect the device.

If the broadcast result is uncertain, do not retry or replace the transaction. Report
the action ID and nonce to Cotsel operations.

Keep only the necessary gas in governance accounts.

## Respond to loss, compromise or unexpected chain activity

1. Suspend the affected access and signer bindings.
2. Keep the intent, transaction, event and role evidence.
3. Read the current on-chain authority.
4. If containment is necessary, ask an unaffected administrator to do the authorized containment action.
5. If a device is lost and its provenance and backup are intact, recover it with official on-device recovery.
6. Verify the recovered address and derivation path before use.
7. If the backup is compromised, prepare a new independent account.
8. Rotate the administrator through the supported quorum process.

Revocation in Auth does not remove an on-chain role. If quorum is unavailable, keep
containment in place and escalate to Security.

## Offboard an administrator

1. Suspend the administrator's organizational access.
2. Revoke the administrator's signer bindings.
3. Read the administrator's on-chain authority.
4. Ask two unaffected administrators to approve the replacement through the supported procedure.
5. Verify that the old address has no relevant permissions.
6. Record the new governance epoch and evidence.
7. Collect or retire the company device.

If the departed administrator held an immutable Treasury identity, assess that authority
separately. Record the residual risk or the cohort migration decision.

## Maintain firmware

1. Read the vendor advisories.
2. Check the backup before a material firmware update.
3. Update one device at a time, so that quorum stays available.
4. Verify the account address after the update.
5. Verify the device display and the signing connection after the update.
