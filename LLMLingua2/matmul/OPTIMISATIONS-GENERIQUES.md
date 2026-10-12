# Optimisations génériques de Transpose et du broadcast

Les optimisations sont implémentées dans SpikyPanda Core et ONNX. Le backend MatMul workers reste isolé dans le harness. L’export, les poids, les entrées et le runtime natif sont conservés.

## Contrats et changements

- `ITensor.cacheable` est un indicateur d’éligibilité, sans promesse d’immutabilité. Le constructeur ONNX marque ses initializers. Les tenseurs non marqués et les appels directs sans contexte restent sans cache.
- `IKernelExecutionContext` transmet l’état natif du nœud de la session à `execute` ou `executeAsync`, comme argument optionnel. Transpose alloue son état via `createNodeState` ; le reset libère le cache. Aucun cache ne vit sur le nœud partagé entre sessions.
- Transpose conserve une copie du contenu d’entrée en bits et un résultat privé. Il vérifie contenu, forme et permutation avant réutilisation et rend un buffer indépendant. Mutation d’entrée, vue décalée, remplacement de buffer et mutation de sortie sont testés. Les accès concurrents à un même buffer restent à synchroniser par l’hôte.
- Le cache retient deux buffers par nœud éligible : copie d’entrée et résultat privé. Les 145 transpositions constantes de ce modèle représentent environ **2,25 Gio par session**, en plus des poids et sorties publiées. La chauffe prépare ce cache.
- `binaryTensor` conserve les règles de broadcast existantes : chemins directs pour formes identiques et scalaires, strides précalculés et coordonnées incrémentales pour les autres formes. Cela bénéficie notamment à Add, Mul, Div et Sub. Les opérations et les stores FP32 restent dans le même ordre.
- Transpose emploie des tuiles 32 × 32 en 2D, des copies de blocs contigus et des coordonnées incrémentales pour les autres permutations. Les activations dynamiques sont recalculées, sans cache implicite.

## Mesures par étape

Une chauffe et un passage profilé par entrée, mesures successives. Ces valeurs diagnostiques ne sont pas des médianes. La charge, la fréquence CPU et la gestion mémoire peuvent les faire varier. Le profil final long comporte notamment une hausse de MatMul, qui n’a pas été modifié par cette intervention ; la durée totale ne mesure donc pas exclusivement l’effet des trois optimisations.

| Entrée | Workers avant (s) | Cache seul (s) | Toutes optimisations (s) |
| --- | ---: | ---: | ---: |
| 1 × 22 | 11.438 | 4.700 | 4.019 |
| 2 × 511 | 128.388 | 124.318 | 82.286 |

### Temps par opérateur

| Entrée | Opérateur | Avant (s) | Après (s) |
| --- | --- | ---: | ---: |
| 1 × 22 | Transpose | 7.579 | 0.660 |
| 1 × 22 | Add | 0.748 | 0.072 |
| 1 × 22 | Div | 0.174 | 0.027 |
| 1 × 22 | Mul | 0.408 | 0.096 |
| 1 × 22 | MatMul | 2.372 | 2.953 |
| 1 × 22 | LayerNormalization | 0.041 | 0.081 |
| 1 × 22 | Softmax | 0.004 | 0.005 |
| 1 × 22 | Erf | 0.025 | 0.036 |
| 2 × 511 | Transpose | 14.947 | 1.547 |
| 2 × 511 | Add | 51.837 | 5.179 |
| 2 × 511 | Div | 19.991 | 5.072 |
| 2 × 511 | Mul | 14.660 | 3.344 |
| 2 × 511 | MatMul | 21.511 | 50.315 |
| 2 × 511 | LayerNormalization | 2.125 | 5.742 |
| 2 × 511 | Softmax | 1.911 | 8.133 |
| 2 × 511 | Erf | 1.135 | 2.570 |

## Modèle complet et fidélité

Une chauffe et trois mesures sur chacun des neuf batches, médiane retenue. La référence JS générique est historique et utilise une mesure par entrée ; le backend workers précédent utilise trois mesures. Les ratios comparent ces campagnes successives. Durées d’inférence et de matérialisation des logits, hors chargement, tokenisation et reconstruction.

| Entrée | JS référence (s) | Workers précédents (s) | Workers optimisés (s) | Gain sur workers |
| --- | ---: | ---: | ---: | ---: |
| 1 × 22 | 20.249 | 10.601 | 4.964 | 2.14 |
| 1 × 23 | 22.182 | 10.673 | 7.632 | 1.40 |
| 1 × 23 | 22.525 | 11.607 | 3.996 | 2.90 |
| 3 × 9 | 24.218 | 10.862 | 3.925 | 2.77 |
| 3 × 15 | 34.621 | 12.316 | 4.556 | 2.70 |
| 2 × 9 | 19.101 | 10.812 | 3.792 | 2.85 |
| 1 × 16 | 18.186 | 11.364 | 3.508 | 3.24 |
| 1 × 16 | 18.034 | 10.599 | 3.468 | 3.06 |
| 2 × 511 | 661.520 | 122.900 | 46.605 | 2.64 |

Passages longs mesurés : 79.641 s, 45.256 s, 46.605 s. Cette étendue rend visible la variation du banc.

Tous les logits, chauffe comprise, sont exactement identiques à la référence JS enregistrée. Les neuf batches passent la comparaison PyTorch, erreur absolue maximale `6.6161156e-05`, sans changement de classe. Les huit résultats complets de compression sont identiques à LLMLingua 0.2.2, par replay des logits. La durée de la chaîne complète avec un forward vivant n’est pas mesurée ici.

## Vérification et reproduction

231 tests passent dans sept suites : cache Transpose, mutations et invalidations, isolation et reset des sessions, broadcast et permutations contre les boucles de référence, valeurs spéciales, dimensions nulles, modèles Transformer et parcours ONNX synchrones/asynchrones. Compilation Core et ONNX réussie.

```powershell
$env:PROFILE_TAG='optimized'
node --max-old-space-size=12288 LLMLingua2/matmul/profile-model.mjs
node --max-old-space-size=12288 LLMLingua2/matmul/run-model-optimized.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-workers-optimized
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/matmul/report-optimized.py
```

Les profils par étape sont dans `results/workers-operator-profile*.json`. La campagne finale est dans `results/workers-model-optimized-benchmark.json`, les logits dans `results/spikypanda-workers-optimized.json` et la validation dans `results/validation-spikypanda-workers-optimized.json`. Les mesures antérieures sont conservées. Les sources natives et expérimentales sont identifiées par leurs empreintes dans la campagne finale.

L’optimisation générique est portable en JavaScript. Le pool MatMul de ces mesures reste une expérience Node, sans validation Web Worker dans le navigateur. Les résultats GPU précédents ne sont pas réévalués ici.
