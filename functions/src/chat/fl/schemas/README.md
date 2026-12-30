# ForeverLearning Activity Player schemas

Copied byte for byte from `contracts/ap/schemas/` in ForeverLearning's integration package `concord-integration-20261204-v1`, except `ap.context.v1.schema.json` and `ap.response.v1.schema.json`, which come from ForeverLearning's setting-changes contract of 2026-12-24 (`ap-setting-changes-contract-20261223`): the response schema byte for byte, and the context schema with the `unsaved_answers` section of `ap-context-attention-schema` (ForeverLearning's knowledge release `concord-knowledge-matrix-1`) as the last of its `properties`, which the contract's copy leaves out and `validate.ts` reads its limits from. Replace them only with newer copies, and update the hashes below. The code validates contexts, responses and opportunity receipts; the receipt relay's tests check its bodies against `ap.delivery-request.v1`, and `ap.delivery-receipt.v1` is kept for reference.

| File | sha256 |
|---|---|
| `ap.context.v1.schema.json` | `2925f1f6189f18fa28396347f4109ee184704ec27777aebd93af66009bcc882e` |
| `ap.delivery-receipt.v1.schema.json` | `efcba14e4426921225d565cecaa876419110f1d7bf94988770f718b750a4ce98` |
| `ap.delivery-request.v1.schema.json` | `c4ea1d43036ae4e7629ab105091d457f674ab48c5b884ec1a1def55f9835fdcf` |
| `ap.opportunity-receipt.v1.schema.json` | `2aedf34b99806589e30867905289cd6c3e9001c77a8cef81475cfcf726298b95` |
| `ap.response.v1.schema.json` | `7c4f5a9a95fd50e2650168ea9a225997ff6d66ee15b108e5402aa303d717c77f` |
