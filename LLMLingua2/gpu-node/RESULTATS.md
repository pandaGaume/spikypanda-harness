# MatMul : mesures relancées

Campagne du 11 octobre 2026. Trois échauffements, sept mesures, données synthétiques FP32. Référence CPU optimisée avec huit workers et poids préparés. Les entrées GPU sont résidentes. Le tableau inclut le runtime et la lecture finale CPU, mais exclut les uploads initiaux.

| Cas | CPU préparé, ms | CUDA, ms (gain) | WebGPU NVIDIA, ms (gain) | WebGPU Intel, ms (gain) |
| --- | ---: | ---: | ---: | ---: |
| projection-short | 1.636 | 0.380 (×4.31) | 1.033 (×1.58) | 1.750 (×0.93) |
| feedforward-short | 6.562 | 0.772 (×8.50) | 1.484 (×4.42) | 2.504 (×2.62) |
| projection-long | 55.461 | 5.583 (×9.93) | 7.857 (×7.06) | 9.068 (×6.12) |
| feedforward-long | 202.388 | 19.283 (×10.50) | 30.443 (×6.65) | 32.126 (×6.30) |

## Résultat résident

| Cas | CUDA, ms | WebGPU NVIDIA, ms | WebGPU Intel, ms |
| --- | ---: | ---: | ---: |
| projection-short | 0.287 | 0.647 | 1.079 |
| feedforward-short | 0.556 | 0.990 | 1.967 |
| projection-long | 4.324 | 5.823 | 6.746 |
| feedforward-long | 14.621 | 21.033 | 24.254 |

Le banc garde les contrôles numériques avec une tolérance GPU `3e-5 + 3e-5 × |référence|`, CPU exact. Les messages d’erreur ne sont plus construits pour chaque élément valide. Les anciennes mesures restent dans `node-gpu-gain-before-operators.json` et `node-gpu-gain-rerun-with-allocation-checks.json` ; les séries sont associées à leurs empreintes et ne sont pas interchangeables.

Un seul backend GPU est actif à la fois. Les timestamps GPU sont mesurés séparément pour WebGPU et ne sont pas inclus dans le tableau principal. Le CPU actuel avec préparation des poids à chaque appel, les coûts d’upload, les échantillons et les empreintes restent dans [node-gpu-gain.json](../results/node-gpu-gain.json).

Les [gains des nouveaux opérateurs et de leur chaîne ONNX](MESURES-OPERATEURS.md) sont mesurés séparément. Ces campagnes ne mesurent pas LLMLingua-2 complet ni le navigateur.
