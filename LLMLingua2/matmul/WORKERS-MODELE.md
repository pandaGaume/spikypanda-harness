# LLMLingua-2 complet avec MatMul workers

Le même export FP32 XLM-RoBERTa large a été exécuté dans le graphe SpikyPanda complet. Seul MatMul utilise le backend expérimental à huit workers. Les autres opérateurs conservent leur implémentation générique. Les 391 initializers, les 2904 nœuds natifs et les entrées tokenisées restent ceux du banc exact.

## Comparaison des durées d'inférence

Une chauffe et trois mesures par batch, médiane retenue pour les workers. Les temps de référence JavaScript et ONNX Runtime CPU proviennent du passage précédent, avec une seule mesure par entrée. La colonne CUDA reprend sa médiane enregistrée précédemment. Ces ratios sont des comparaisons de bancs successifs, sans garantie de vitesse indépendante du matériel ou de ses conditions de charge.

| Batch x séquence | JS référence (s) | JS workers (s) | Gain | ORT CPU (s) | CUDA (s) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 x 22 | 20.249 | 10.601 | 1.91 | 0.068 | 0.327 |
| 1 x 23 | 22.182 | 10.673 | 2.08 | 0.055 | 0.354 |
| 1 x 23 | 22.525 | 11.607 | 1.94 | 0.058 | 0.259 |
| 3 x 9 | 24.218 | 10.862 | 2.23 | 0.053 | 0.321 |
| 3 x 15 | 34.621 | 12.316 | 2.81 | 0.065 | 0.271 |
| 2 x 9 | 19.101 | 10.812 | 1.77 | 0.034 | 0.274 |
| 1 x 16 | 18.186 | 11.364 | 1.60 | 0.033 | 0.291 |
| 1 x 16 | 18.034 | 10.599 | 1.70 | 0.033 | 0.331 |
| 2 x 511 | 661.520 | 122.900 | 5.38 | 1.169 | 0.384 |

Les durées comprennent l'inférence native et la matérialisation des logits, après chargement des poids. Elles excluent la tokenisation et la reconstruction. Le pool persiste entre les passages ; B est packé et copié en mémoire partagée à chaque MatMul. Le cache de poids constants du microbenchmark n'est pas utilisé.

## Répartition mesurée

Chaque passage active 193 MatMul. Leur temps cumulé comprend packing, allocations, copies de A et B, dispatch et attente des workers. Le reste est la durée totale diminuée de ces appels ; il inclut les autres kernels, le scheduler, les publications et les coûts de gestion mémoire. Les médianes ci-dessous sont calculées séparément, elles ne s'additionnent donc pas nécessairement à la médiane totale.

| Batch x séquence | MatMul workers (s) | Reste du graphe (s) |
| --- | ---: | ---: |
| 1 x 22 | 2.099 | 8.460 |
| 1 x 23 | 2.081 | 8.585 |
| 1 x 23 | 2.173 | 9.434 |
| 3 x 9 | 2.358 | 8.504 |
| 3 x 15 | 2.931 | 9.398 |
| 2 x 9 | 2.488 | 8.253 |
| 1 x 16 | 2.400 | 8.964 |
| 1 x 16 | 2.377 | 8.222 |
| 2 x 511 | 20.838 | 102.063 |

Cette répartition montre pourquoi le gain d'un kernel isolé ne se transpose pas directement à la durée du Transformer. Elle ne permet pas d'attribuer tout le reste à un opérateur précis : un profil plus détaillé serait nécessaire.

## Fidélité

Les logits de chaque passage, chauffe comprise, sont exactement égaux aux valeurs de la référence générique enregistrée : aucun élément numérique différent. Les neuf batches passent également la comparaison à PyTorch, avec une erreur absolue maximale sur les tokens actifs de `6.6161156e-05` et aucun changement de classe.

La pipeline officielle LLMLingua 0.2.2 rejouée avec ces logits conserve les huit résultats complets, y compris textes compressés et étiquettes de mots. La tokenisation et la reconstruction sont vérifiées par ce replay, mais leur durée complète avec un forward workers vivant n'est pas mesurée par cette campagne.

Les anomalies amont documentées restent identiques. Aucune quantification ni réduction du modèle n'est introduite. Aucun kernel générique n'est modifié par cette expérience.

## Fichiers et reproduction

Les logits sont dans `results/spikypanda-workers.json`, les mesures et les empreintes dans `results/workers-model-benchmark.json`, la validation dans `results/validation-spikypanda-workers.json` et les sorties dans `results/reconstructed-spikypanda-workers.json`.

```powershell
node --max-old-space-size=12288 LLMLingua2/matmul/run-model.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-workers
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/matmul/report-model.py
```

Le runtime reste `ComputeGraph.inferAsync`. Les backends sont sélectionnés dans une instance locale du registre. Cette campagne Node ne constitue pas une validation Web Worker ou WebGPU dans le navigateur.
