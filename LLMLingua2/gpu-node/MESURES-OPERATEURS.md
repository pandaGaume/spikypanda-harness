# Mesures des nouveaux kernels WebGPU

Campagne du 11 octobre 2026, Node v22.20.0, CPU Intel(R) Core(TM) Ultra 7 255H. WebGPU natif Dawn/D3D12 sur RTX 4050 Laptop et Intel Arc 140T. Trois échauffements puis sept mesures ; médianes. Entrées synthétiques FP32, pipelines chauds, uploads initiaux exclus et mesurés séparément. Les validations numériques et libérations se font hors chronométrage.

## Résultat résident sur GPU

Le temps comprend le runtime ONNX natif, l’allocation de sortie et la complétion GPU. Les opérateurs CPU sont les kernels génériques existants, sans pool de workers. Pour la chaîne, MatMul utilise le kernel CPU optimisé avec huit workers et des poids préparés en mémoire partagée.

| Cas | CPU, ms | WebGPU NVIDIA, ms (gain) | WebGPU Intel, ms (gain) |
| --- | ---: | ---: | ---: |
| add-bias-long | 6.406 | 2.327 (×2.75) | 4.538 (×1.41) |
| mul-scalar-long | 1.669 | 0.579 (×2.88) | 1.127 (×1.48) |
| erf-short | 0.643 | 0.429 (×1.50) | 0.843 (×0.76) |
| erf-long | 28.419 | 2.558 (×11.11) | 2.975 (×9.55) |
| softmax-attention-long | 60.613 | 7.113 (×8.52) | 7.529 (×8.05) |
| layernorm-short | 0.629 | 0.458 (×1.37) | 0.963 (×0.65) |
| layernorm-long | 23.344 | 0.494 (×47.24) | 1.139 (×20.50) |
| transpose-attention-long | 1.129 | 0.609 (×1.85) | 1.610 (×0.70) |
| gather-embedding-long | 0.849 | 0.580 (×1.46) | 1.173 (×0.72) |
| reshape-long | 5.126 | 2.578 (×1.99) | 2.871 (×1.79) |
| onnx-chain-long | 399.090 | 29.140 (×13.70) | 34.486 (×11.57) |

## Avec lecture du résultat vers le CPU

| Cas | WebGPU NVIDIA, ms (gain CPU) | WebGPU Intel, ms (gain CPU) |
| --- | ---: | ---: |
| add-bias-long | 9.561 (×0.67) | 10.978 (×0.58) |
| mul-scalar-long | 2.429 (×0.69) | 3.062 (×0.55) |
| erf-short | 0.818 (×0.79) | 1.280 (×0.50) |
| erf-long | 9.235 (×3.08) | 9.746 (×2.92) |
| softmax-attention-long | 20.403 (×2.97) | 20.904 (×2.90) |
| layernorm-short | 0.742 (×0.85) | 1.526 (×0.41) |
| layernorm-long | 2.312 (×10.10) | 3.010 (×7.76) |
| transpose-attention-long | 2.379 (×0.47) | 4.077 (×0.28) |
| gather-embedding-long | 2.378 (×0.36) | 3.114 (×0.27) |
| reshape-long | 9.559 (×0.54) | 9.597 (×0.53) |
| onnx-chain-long | 36.224 (×11.02) | 41.338 (×9.65) |

La lecture finale peut effacer le gain des opérations simples. Elle est absente entre les nœuds de la chaîne résidente ; il ne faut donc pas additionner les temps des opérateurs avec lecture pour estimer une inférence GPU. Les changements de forme copient encore les valeurs sur GPU.

## Chaîne ONNX déclarative

[benchmark-chain.json](benchmark-chain.json) déclare cinq nœuds : MatMul → Add → Relu → LayerNormalization → Softmax. Le même graphe passe par le builder et le runtime natifs côté CPU et GPU. A est de forme `2 × 511 × 1024`, B `1024 × 4096` ; la sortie compte 4 186 112 valeurs. Les paramètres sont synthétiques. Aucun upload supplémentaire pendant les passages et toutes les allocations sont libérées. Il s’agit d’un banc de cinq opérateurs, pas d’un bloc Transformer implémenté en code ni du modèle LLMLingua-2 complet.

## MatMul relancé et contrôle du banc

Les [mesures MatMul relancées](RESULTATS.md) conservent leurs cas et leurs baselines. Le banc construisait un message texte par élément vérifié, même en cas de succès. Cette construction a été remplacée par un message créé uniquement en cas d’erreur, avec les mêmes contrôles numériques. La validation reste hors chronométrage. Cette correction réduit les allocations susceptibles de déclencher du garbage collection pendant un passage suivant ; aucun profil GC ne permet d’attribuer toute la variabilité à cette cause. La série avant correction est conservée dans `node-gpu-gain-rerun-with-allocation-checks.json`.

Données détaillées, sept échantillons par cas, matériel et SHA-256 : [webgpu-operators-gain.json](../results/webgpu-operators-gain.json).

```powershell
node LLMLingua2/gpu-node/benchmark-operators.mjs
node LLMLingua2/gpu-node/benchmark-gain.mjs
```
