# LLMLingua-2 complet avec WebGPU

Mesures du 11 octobre 2026, Node 22.20.0 et Dawn/D3D12, RTX 4050 Laptop et Intel Arc 140T. Le modèle est le checkpoint et l’export exact précédemment validés, préparés par la passe existante qui replie les transpositions de poids. Les 2366 opérateurs et leurs liens sont matérialisés par OnnxGraphBuilder ; 824 opérateurs utilisent des kernels WebGPU, les opérations de contrôle et de forme restent sur CPU. Aucun bloc Transformer n’est décrit en code.

## Inférence du modèle et lecture des logits

Une chauffe et trois mesures par batch, médiane. Le chargement, la préparation des poids, la tokenisation et la reconstruction sont exclus. Les poids sont résidents ; une seule lecture CPU matérialise les logits à la sortie. Les autres uploads enregistrés concernent les petites constantes et contrôles CPU, pas les poids.

| Batch × tokens | CPU JS préparé, s¹ | CUDA PyTorch, s¹ | ONNX Runtime CPU, s¹ | WebGPU NVIDIA, s | WebGPU Intel, s | Gain JS → NVIDIA |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 × 22 | 2.778 | 0.327 | 0.068 | 0.452 | 0.571 | ×6.14 |
| 1 × 23 | 2.864 | 0.354 | 0.055 | 0.532 | 0.682 | ×5.38 |
| 1 × 23 | 2.832 | 0.259 | 0.058 | 0.592 | 0.688 | ×4.78 |
| 3 × 9 | 2.898 | 0.321 | 0.053 | 0.673 | 0.814 | ×4.30 |
| 3 × 15 | 3.561 | 0.271 | 0.065 | 0.642 | 0.840 | ×5.54 |
| 2 × 9 | 2.797 | 0.274 | 0.034 | 0.541 | 0.688 | ×5.17 |
| 1 × 16 | 2.944 | 0.291 | 0.033 | 0.511 | 0.626 | ×5.76 |
| 1 × 16 | 2.811 | 0.331 | 0.033 | 0.521 | 0.643 | ×5.39 |
| 2 × 511 | 36.050 | 0.384 | 1.169 | 2.480 | 5.037 | ×14.53 |

¹ Baselines des campagnes déjà conservées, non relancées pendant ce passage. Le CPU JS utilise le modèle préoptimisé et les MatMul workers ; le packing des poids reste celui de cette baseline. ONNX Runtime est un autre moteur natif. CUDA est le backend PyTorch complet, pas l’addon Node limité à MatMul. Ces comparaisons entre campagnes ne remplacent pas une mesure simultanée dans les mêmes conditions.

## Compression complète en direct

Le banc reprend la compression officielle LLMLingua 0.2.2 : texte, tokenisation, sélection des contextes, appels du graphe en direct puis reconstruction. Le modèle Python est chargé sur CPU pour conserver l’API officielle, et son forward appelle le service Node ; aucune inférence Transformer ni kernel GPU n’est exécuté par PyTorch dans ce chemin WebGPU. Aucun logit préenregistré ne sert à calculer le texte. Les vérifications interviennent après le chronométrage.

Session chaude, une chauffe et trois mesures par scénario ; le démarrage est enregistré séparément dans les JSON.

| Scénario | WebGPU NVIDIA, s | WebGPU Intel, s | CUDA historique, s |
| --- | ---: | ---: | ---: |
| francais | 0.505 | 0.561 | 0.321 |
| english | 0.543 | 0.672 | 0.296 |
| forced-words-digits | 0.556 | 0.670 | 0.268 |
| multilingual-batch | 0.636 | 0.807 | 0.290 |
| context-selection | 1.134 | 1.506 | 0.612 |
| word-first-target-budget | 0.489 | 0.666 | 0.282 |
| forced-consecutive | 0.490 | 0.812 | 0.270 |
| chunking-over-512 | 2.521 | 3.523 | 0.350 |

La campagne CUDA historique utilisait cinq mesures par scénario ; elle est conservée telle quelle. Les campagnes inférence seule et compression complète ont des sessions et états de chauffe distincts. Les temps Intel du batch long varient sensiblement entre ces campagnes ; on ne doit pas soustraire leurs médianes pour estimer le coût de tokenisation. Les échantillons bruts permettent d’observer cette variabilité.

## Conformité et ressources

Les neuf batches passent sur chacun des deux GPU : logits actifs comparés à la référence officielle avec `atol=rtol=5e-4`, aucune différence de classe. Les huit sorties de compression sont exactement identiques, y compris le scénario long, les mots imposés, la sélection de contextes et les langues multiples. Cette conformité est vérifiée sur les logits enregistrés puis à nouveau sur les appels en direct du banc complet.

Les 2,24 Go de poids sont attachés aux états des nœuds sources de la session. Les résultats intermédiaires sont libérés après leur dernier consommateur, d’après les noms de tenseurs et les usages déclarés dans ONNX ; ce suivi mémoire ne remplace ni le runtime ni son ordonnanceur. Le graphe est parcouru par le runtime natif. Après chaque inférence, le banc vérifie qu’il ne reste que les allocations de poids. À la fermeture, le backend libère toutes ses ressources.

Le device demande explicitement des limites de buffer et de binding de 1 Gio, supportées par les deux adaptateurs de cette machine, pour la table d’embeddings. Ce chargement ne démontre pas la compatibilité avec un navigateur ou un adaptateur dont les limites sont inférieures ; une préparation en shards reste nécessaire dans ce cas.

## Reproduction et preuves

```powershell
node --max-old-space-size=12288 LLMLingua2/gpu-node/run-model.mjs high-performance
node --max-old-space-size=12288 LLMLingua2/gpu-node/run-model.mjs low-power
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-webgpu-nvidia
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-webgpu-intel
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/gpu-node/benchmark-pipeline.py high-performance
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/gpu-node/benchmark-pipeline.py low-power
```

Les rapports d’inférence conservent les empreintes du runner mesuré avant l’ajout du mode service ; les rapports de compression en direct enregistrent les sources actuelles utilisées. La logique d’inférence a été extraite dans une fonction partagée pour les deux modes.

- [Inférence NVIDIA](../results/spikypanda-webgpu-nvidia-benchmark.json), [validation NVIDIA](../results/validation-spikypanda-webgpu-nvidia.json).
- [Inférence Intel](../results/spikypanda-webgpu-intel-benchmark.json), [validation Intel](../results/validation-spikypanda-webgpu-intel.json).
- [Compression en direct NVIDIA](../results/webgpu-nvidia-pipeline-benchmark.json), [compression en direct Intel](../results/webgpu-intel-pipeline-benchmark.json).
