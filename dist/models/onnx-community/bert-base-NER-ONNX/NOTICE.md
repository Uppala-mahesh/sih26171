# NER model notice

This directory contains the quantized ONNX conversion of [`dslim/bert-base-NER`](https://huggingface.co/onnx-community/bert-base-NER-ONNX), distributed by ONNX Community under the MIT license declared by the upstream repository.

The model was fine-tuned on the English CoNLL-2003 named-entity dataset. The model card reports 0.9259 F1 on its test set; Drishti has not measured that result, and it is not a guarantee for names in arbitrary web pages.

Drishti uses the `PER` class only. The result is combined with deterministic PII patterns and UI-label exclusions. The model never receives text over the network: inference runs in the packaged extension offscreen document.
