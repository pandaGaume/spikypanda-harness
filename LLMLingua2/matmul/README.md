# Expérience MatMul JavaScript et workers

Le kernel générique SpikyPanda reste la référence de cohérence. Cette expérience ajoute des implémentations séparées dans ce dossier. Aucune source du kernel générique n'est modifiée par ce travail.

## Algorithme et intégration

`kernels.mjs` implémente un microkernel scalaire 4 x 4 avec 16 accumulateurs, une disposition de B par panneaux de quatre colonnes et un calcul réparti en tuiles. Les stratégies de packing et de découpage sont inspirées des techniques GEMM examinées dans l'étude MLAS. Aucun code MLAS n'a été copié et aucune instruction SIMD ou assembleur MLAS n'est portée ici.

Chaque cellule accumule ses produits dans le même ordre K que la référence, en nombres JavaScript, puis écrit une seule fois en FP32. Cela conserve les résultats exactement sur les entrées finies testées. Cette constatation ne constitue pas une certification pour toutes les entrées, notamment les valeurs non finies.

`pool.mjs` utilise des workers Node persistants. Les opérandes et le résultat occupent des SharedArrayBuffer. Chaque worker reçoit une plage distincte de tuiles et écrit uniquement ses cellules. Le processus appelant attend les réponses avant de lire le résultat. Cette version emploie des vues couvrant leurs buffers entiers ; le traitement de vues décalées et une admission complète des tailles restent à ajouter pour une API de production.

`backend.mjs` fournit deux enregistrements optionnels, `experimental-js-blocked` et `experimental-js-workers`. Les nœuds héritent de `OnnxOpNode` et utilisent le registre existant. Le backend workers passe par `executeAsync` et `ComputeGraph.inferAsync` ; le runtime du graphe reste celui de SpikyPanda. Les règles de broadcast et d'indexation des batches sont réutilisées depuis les utilitaires ONNX natifs.

Les adaptateurs de graphe actuels préparent B à chaque appel. Le benchmark préconditionné démontre un gain potentiel avec des poids constants, mais ce cache n'est pas encore intégré à l'adaptateur. Il faudra identifier les tensors immuables, tenir compte de leurs vues et versions, et porter le cache dans la session du backend.

## Mesures

Machine : Intel Core Ultra 7 255H, 16 processeurs logiques, Node 22.20.0. Sept formes représentatives des projections, du FFN et de l'attention XLM-RoBERTa. Les dimensions cachées, intermédiaires et de têtes sont contrôlées contre le config du checkpoint : 1024, 4096 et 16. Les séquences 22 et 511 et les batches 1 et 2 reprennent les tailles du banc LLMLingua-2.

Les valeurs sont synthétiques, déterministes et en FP32 ; ce ne sont pas les activations capturées du modèle. Une chauffe et trois mesures par variante, médiane retenue. Les distributions brutes figurent dans `results/matmul-workers.json`. Les pools sont créés avant les mesures. Les vérifications de précision sont effectuées hors chronomètre.

| Forme | Référence (ms) | Blocs avec packing (ms) | 8 workers avec préparation (ms) | 8 workers, B préparé (ms) |
| --- | ---: | ---: | ---: | ---: |
| projection-short | 27.89 | 11.89 | 7.08 | 2.59 |
| ffn-expand-short | 91.57 | 46.13 | 28.00 | 5.74 |
| ffn-contract-short | 88.14 | 43.55 | 25.08 | 6.78 |
| attention-short | 1.49 | 0.26 | 1.15 | 0.97 |
| projection-long | 756.44 | 300.47 | 61.36 | 54.05 |
| ffn-expand-long | 3163.99 | 1293.82 | 226.17 | 222.09 |
| attention-long | 460.96 | 170.64 | 34.07 | 33.03 |

Le mode complet workers inclut le packing de B, ses copies en mémoire partagée, la copie de A, l'allocation de sortie et les messages aux workers. Le mode B préparé exclut son packing et son installation initiale en mémoire partagée ; il inclut toujours copie de A, sortie et dispatch. Il est réutilisable seulement quand B est immutable. Pour l'attention, B varie normalement à chaque passage : le mode complet est donc le résultat directement pertinent.

Les améliorations des grands kernels atteignent environ 14 fois avec huit workers. Sur les petites projections constantes, le packing amorti permet environ 11 à 16 fois. La petite projection 22 x 1024 utilise ici mieux quatre workers que huit : 2,08 ms contre 2,59 ms avec B préparé. La petite attention est plus rapide avec le calcul par blocs seul : 0,26 ms contre 1,15 ms pour huit workers en mode complet.

Ces résultats suggèrent une admission du parallélisme selon le travail à réaliser et le coût de préparation, plutôt qu'un nombre fixe de workers. Ils ne mesurent ni la compression complète avec ce backend ni un gain certain sur tous les processeurs. Le parallélisme Node de cette expérience n'est pas encore une implémentation Web Worker dans le navigateur.

## Cohérence et tests

Toutes les variantes du benchmark produisent exactement les valeurs FP32 de la référence : aucun élément différent sur les sept jeux de données. Trois tests passent. Ils couvrent vecteurs et produit scalaire, broadcast de batches, tuiles incomplètes, dimensions nulles, contractions invalides et intégration de quatre fixtures MatMul ONNX dans le graphe natif. Les fixtures sont exécutées deux fois dans le parcours asynchrone pour contrôler la réutilisation du pool.

Les sources génériques ne sont pas changées. Le banc identifie leur SHA-256, les sources expérimentales, la version Node et le processeur. Les backends GPU existants restent indépendants de cette expérience.

## Reproduction

Après compilation du Core et du module ONNX SpikyPanda :

```powershell
node --test LLMLingua2/matmul/backend.test.mjs
node LLMLingua2/matmul/benchmark.mjs
```

`SPIKYPANDA_ROOT` permet de choisir le dépôt SpikyPanda. Le benchmark conserve ses résultats dans `LLMLingua2/results/matmul-workers.json`.

## Suite proposée

Formaliser la résidence et l'immutabilité de B pour amortir le packing, puis sélectionner le nombre de workers selon les formes et le budget de la session. Le modèle complet a maintenant été mesuré : voir [WORKERS-MODELE.md](WORKERS-MODELE.md), avec neuf batches, trois mesures par batch et huit reconstructions conformes. Les durées mesurées portent sur l’inférence, hors tokenisation et reconstruction. Pour le navigateur, le microkernel JavaScript est réutilisable, mais le transport du pool doit être adapté aux Web Workers, avec les conditions d'accès à SharedArrayBuffer. WASM SIMD et WebGPU restent des pistes séparées à comparer.

## Profil du modèle complet

Le [profil des opérateurs](PROFIL-OPERATEURS.md) mesure une entrée courte et le batch 2 × 511, avec contrôle exact des logits. Il identifie les transpositions de poids comme premier coût du court, et Add, Div, Mul comme première famille du long. Les sources du profileur et les données par nœud sont conservées séparément du banc de performance.

## Optimisations génériques ultérieures

Le [rapport des optimisations génériques](OPTIMISATIONS-GENERIQUES.md) décrit le cache Transpose porté par les sessions natives, les boucles optimisées de broadcast et les transpositions dynamiques. Cette intervention ultérieure modifie Core et ONNX ; les mentions de kernels inchangés dans les sections précédentes décrivent le banc MatMul initial.

La [préoptimisation du modèle](../optimization/RESULTATS.md) supprime maintenant les transpositions de poids constants avant la matérialisation du runtime. La campagne dédiée vérifie que le cache Transpose n’est plus activé pour LLMLingua-2.
