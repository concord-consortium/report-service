# ForeverLearning Activity Player schemas

Copied byte for byte from `contracts/ap/schemas/` in ForeverLearning's integration package `concord-integration-20261204-v1`, except `ap.context.v1.schema.json`, which is `ap-context-attention-schema` from ForeverLearning's knowledge release `concord-knowledge-matrix-1`: the package's context schema with `unsaved_answers` added, its only difference. Replace them only with newer copies, and update the hashes below. The code validates contexts, responses and opportunity receipts; the receipt relay's tests check its bodies against `ap.delivery-request.v1`, and `ap.delivery-receipt.v1` is kept for reference.

| File | sha256 |
|---|---|
| `ap.context.v1.schema.json` | `0795a185fa7468a14f6f2290f279b58e4a1c2fc23915869e1e6f5e09db4c228c` |
| `ap.delivery-receipt.v1.schema.json` | `efcba14e4426921225d565cecaa876419110f1d7bf94988770f718b750a4ce98` |
| `ap.delivery-request.v1.schema.json` | `c4ea1d43036ae4e7629ab105091d457f674ab48c5b884ec1a1def55f9835fdcf` |
| `ap.opportunity-receipt.v1.schema.json` | `2aedf34b99806589e30867905289cd6c3e9001c77a8cef81475cfcf726298b95` |
| `ap.response.v1.schema.json` | `137b5c490d80821fb6ea015b78f2296cdc609c6347050d4f0a57a522592b4d96` |
