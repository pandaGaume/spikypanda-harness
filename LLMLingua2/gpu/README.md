# Backend CUDA isolé de LLMLingua-2

Le modèle complet passe les 8 scénarios de compression et les 9 batches. Les textes compressés, étiquettes et autres champs sont identiques à la référence officielle. Aucun changement de classe n'est observé. Les résultats sont conservés séparément du passage CPU précédent.

## Architecture

`run.mjs` importe exactement le même export ONNX et construit le même graphe de 2904 nœuds avec `OnnxGraphBuilder`. Le registre existant reçoit des factories de priorité 100, backend `cuda-pytorch-kernel`, uniquement dans cette instance. Les kernels génériques restent disponibles sans dépendance CUDA.

`backend.mjs` adapte les nœuds ONNX au contrat `executeAsync`. Chaque activation du runtime natif appelle un opérateur du service `worker.py`. Le service ne parcourt pas le graphe et n'appelle ni le forward complet de Transformers ni ONNX Runtime. Il utilise les opérations PyTorch/CUDA pour MatMul, Gather des embeddings, LayerNormalization, Softmax, Erf, les calculs élémentaires et les transformations de données. Le contrôle des dimensions et les constantes restent sur CPU lorsque leurs entrées y sont.

Le processus Python persistant constitue la session de calcul. Les 391 poids sont chargés une fois sur GPU. Les liens portent des handles de tensors, sans rapatrier les activations CUDA entre les opérateurs. Les constantes et les vues des poids sont conservées ; les tensors temporaires sont libérés après leurs dernières consommations. Seuls les logits finaux sont téléchargés explicitement par passage. Les petits contrôles CPU peuvent être transférés vers CUDA selon les besoins des opérateurs. Le compteur `weight_uploads` concerne les poids, pas ces transferts de contrôle.

`GpuTensor.data` refuse une lecture implicite des données CUDA. Les handles provenant d'une autre session sont rejetés. CUDA est obligatoire pour ce backend, sans fallback silencieux. Les références sont propres au passage en cours : cette première version utilise une session séquentielle et ne permet pas plusieurs inférences simultanées ni la réutilisation des tensors temporaires après `begin`.

Deux adaptations générales du Core sont nécessaires : le parcours asynchrone livre les événements de publication aux liens avant d'activer leurs consommateurs ; le renommage des sorties conserve le prototype et les descripteurs des tensors sans lire leurs données. Aucun kernel générique ne contient de logique GPU. Le test `async-compute.test.ts` vérifie ces deux propriétés sur une chaîne et plusieurs entrées successives.

## Mesures

Matériel : NVIDIA GeForce RTX 4050 Laptop GPU, PyTorch 2.11.0+cu128, Node 22.20.0. Calcul FP32, TF32 désactivé. Une chauffe puis trois passages mesurés par batch, médiane retenue. La durée CUDA inclut le parcours du graphe natif, les échanges du service et le téléchargement final synchronisé. Elle exclut le chargement des poids, la tokenisation et la reconstruction. Les durées JavaScript et ONNX Runtime CPU proviennent du passage précédent et ne sont pas des médianes de ce nouveau benchmark.

| Batch x séquence | JavaScript CPU (s) | Backend CUDA (s) | Rapport JS/CUDA | ONNX Runtime CPU (s) |
| --- | ---: | ---: | ---: | ---: |
| 1 x 22 | 20.249 | 0.327 | 62 | 0.068 |
| 1 x 23 | 22.182 | 0.354 | 63 | 0.055 |
| 1 x 23 | 22.525 | 0.259 | 87 | 0.058 |
| 3 x 9 | 24.218 | 0.321 | 75 | 0.053 |
| 3 x 15 | 34.621 | 0.271 | 128 | 0.065 |
| 2 x 9 | 19.101 | 0.274 | 70 | 0.034 |
| 1 x 16 | 18.186 | 0.291 | 62 | 0.033 |
| 1 x 16 | 18.034 | 0.331 | 54 | 0.033 |
| 2 x 511 | 661.520 | 0.384 | 1722 | 1.169 |

Erreur absolue maximale CUDA sur les logits actifs : `3.8564205e-05`. Tolérances absolue et relative : `5e-4`. Pic des tensors alloués via PyTorch : `2.160 GiB`. Ce compteur ne comprend pas toute la mémoire réservée par CUDA, son contexte ou le cache de l'allocateur.

Sur les petites entrées, ONNX Runtime CPU reste plus rapide. Le gain sur JavaScript est considérable, particulièrement sur le batch long. Cela établit une voie d'accélération concrète, sans qualifier encore le backend pour la production.

`cuda_event_span_ms` contient les intervalles entre événements CUDA placés autour des appels. Ces intervalles peuvent inclure l'attente de commandes du service et ne constituent pas un profil pur du temps d'exécution des kernels. Ne pas additionner ces nombres pour attribuer les coûts aux seuls opérateurs GPU.

## Reproduction

Les poids, l'export et l'environnement Python du banc doivent déjà être présents. PyTorch doit être une distribution CUDA compatible avec le GPU et son pilote. Compiler Core et ONNX avant exécution.

```powershell
node LLMLingua2/gpu/run.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-gpu
node --test LLMLingua2/gpu/backend.test.mjs
```

`SPIKYPANDA_ROOT` permet de sélectionner le dépôt SpikyPanda. Le service utilise le Python de `LLMLingua2/.venv`.

Les fichiers `results/spikypanda-gpu.json`, `gpu-benchmark.json`, `validation-spikypanda-gpu.json` et `reconstructed-spikypanda-gpu.json` permettent de contrôler mesures, logits et sorties. `gpu-runtime.json` identifie les sources de ce passage.

## Portée et suite

Cette version est adaptée à l'export exact FP32 opset 17 testé. Son catalogue de 23 opérateurs ne vaut pas prise en charge générale de tous les variantes, types et opsets ONNX. Le builder conserve actuellement une copie CPU des paramètres, en plus des poids CUDA. Le transport JSON par opérateur ajoute un coût visible sur les petites séquences.

La préparation des textes et la reconstruction restent celles de LLMLingua 0.2.2, avec les anomalies amont déjà documentées. Les intégrer au harness et déclarer la capacité CUDA auprès du broker reste un travail distinct. Les prochaines optimisations sont un transport plus léger et des kernels fusionnés choisis par le registre, en conservant le graphe et les contextes du runtime.

## Vérification

Les 263 tests des six suites d'opérateurs CPU et de la nouvelle chaîne asynchrone passent. Les trois tests d'isolation du backend passent. La suite supplémentaire `execution/static.test.ts` compte huit succès et un échec de débordement sur un cycle à lien retardé ; cet échec a été reproduit avec les fichiers `execution.graph.ts` et `execution.scheduler.ts` de HEAD, avant les modifications CUDA. Le chemin synchrone correspondant est inchangé.

## Compression complète

Les [mesures de la chaîne complète](PIPELINE-RESULTATS.md) passent toutes sous une seconde sur les huit scénarios : 612 ms en médiane avec sélection des contextes, 350 ms pour le texte long. La session est chaude ; le démarrage initial prend environ 27 secondes. Ces chiffres CUDA sont distincts de ceux du provider ONNX Runtime CPU.

