# Opérateurs WebGPU du graphe ONNX

Les kernels supplémentaires sont dans `packages/dev/onnx/src/onnx/backends/webgpu/` de SpikyPanda. Le modèle conserve ses nœuds, liens, attributs et poids ONNX. Les changements concernent la sélection des kernels et les capacités de la session, sans classe Transformer ni séquence de couches codée en JavaScript.

## Opérateurs implémentés

| Famille | Opérateurs | Traitement |
| --- | --- | --- |
| Calcul matriciel | MatMul | Kernel existant par tuiles 8 × 8 |
| Élémentaires | Add, Sub, Mul, Div, Pow | Broadcast multidimensionnel, scalaires inclus |
| Activations | Relu, Sigmoid, Tanh, Erf, Exp, Sqrt | FP32 ; la décomposition GELU existante reste une succession de nœuds ONNX |
| Normalisation | Softmax | Maximum puis somme parallèles, axe positif ou négatif, axe non terminal supporté |
| Normalisation | LayerNormalization | Réductions parallèles sur les dimensions à partir de `axis`, scale/bias broadcastables, sorties moyenne et inverse de l’écart-type optionnelles |
| Permutations | Transpose | Permutation issue de `perm` ou inversion des axes par défaut |
| Indexation | Gather | Données résidentes, indices CPU contrôlés et transférés, indices négatifs et multidimensionnels |
| Formes | Reshape, Flatten, Squeeze, Unsqueeze | Forme calculée à partir des métadonnées et contrôles CPU, copie GPU des valeurs |

Les réductions utilisent des workgroups de 64 threads. Les grands tenseurs sont dispatchés sur une grille 2D ; un cas de 4 194 305 éléments vérifie le passage au-delà de 65 535 workgroups, ainsi qu’un Softmax sur 65 536 lignes. Les pipelines sont spécialisés par forme et attributs, mis en cache avec une limite de 64 entrées. La spécialisation des shaders ne transforme pas la topologie du modèle. La variante MatMul reste distincte et inchangée.

## Contrats et raccordement

`DeviceOpNode` transmet l’opérateur et un descripteur ONNX au backend trouvé dans le contexte de la session. `DeviceMatMulNode` reste disponible pour les usages existants. Le troisième argument optionnel de `IComputeBackend.execute` porte les attributs et le nombre de sorties ; les backends MatMul existants restent compatibles.

Le registre est local à la construction du graphe :

```typescript
const registry = createRegistry();
registerDeviceOperators(registry, "webgpu", WEBGPU_OPERATORS);
const { graph } = new OnnxGraphBuilder(registry).build(model);
const session = new Session(graph);
const detach = attachComputeBackend(session, backend);
```

Le runtime et les liens natifs déterminent l’exécution. Le code ci-dessus choisit les kernels et attache une capacité ; il ne décrit aucune couche du modèle. La discovery du broker et l’exposition des capacités du harness restent distinctes de ce banc de calcul.

Le transport Node/Dawn reconnaît les références de tenseurs résidents et les sorties multiples. Les indices de Gather, formes de Reshape et axes de Squeeze/Unsqueeze restent des contrôles CPU explicites. Il rejette ces contrôles lorsqu’ils sont fournis comme allocations GPU, plutôt que de les télécharger silencieusement. Les valeurs des paramètres de contrôle restent des FP32 dans le contrat ITensor actuel ; ce travail n’ajoute pas de stockage INT64.

## Validation

Les [résultats NVIDIA](../results/webgpu-operators-nvidia.json) et [résultats Intel](../results/webgpu-operators-intel.json) comprennent chacun 51 cas numériques, comparés aux kernels génériques CPU avec la tolérance `3e-5 + 3e-5 × |référence|`. Les cas couvrent le broadcast, les dimensions nulles, les axes non terminaux, les dimensions non multiples de 64, les indices négatifs, les exposants entiers sur bases négatives, les formes et les sorties statistiques de normalisation. Des cas invalides vérifient les erreurs de dimensions, indices et attributs.

Le fixture [operator-chain.json](operator-chain.json) est matérialisé par `OnnxGraphBuilder` pour les deux registres : MatMul, Add, Relu, LayerNormalization et Softmax. La session GPU le parcourt sans upload supplémentaire ni téléchargement intermédiaire. Une seule lecture finale compare le résultat. Toutes les allocations sont libérées.

Le Flatten générique CPU ne normalise actuellement pas les axes négatifs. Le banc utilise son axe positif équivalent pour cette comparaison, avec une note explicite dans les JSON. L’implémentation CPU n’a pas été modifiée.

Les suites MatMul CUDA et WebGPU précédentes ont également été rejouées pour vérifier leurs chaînes, sessions concurrentes et allocations. Les tests opérateurs ne constituent pas encore une validation de LLMLingua-2 complet ni du navigateur.

```powershell
node LLMLingua2/gpu-node/validate-operators.mjs high-performance
node LLMLingua2/gpu-node/validate-operators.mjs low-power
```

## Limites actuelles

Les valeurs calculées sont FP32. La campagne valide des entrées finies ; elle ne démontre pas toutes les sémantiques IEEE pour NaN et infinis des fonctions WGSL. LayerNormalization refuse un domaine normalisé de taille nulle et un `stash_type` autre que FLOAT. Les limites matérielles de buffer, de bindings et de nombre de workgroups restent vérifiées ; les grandes tables d’embeddings devront être shardées avant le runtime.

Les changements de forme recopient actuellement les valeurs sur GPU. Une vue avec propriété mémoire partagée serait une optimisation ultérieure, qui exige un contrat de durée de vie explicite. Les opérateurs non enregistrés gardent leur kernel CPU ; leur raccordement à une sortie GPU exige une frontière de téléchargement explicite. Il n’existe aucun repli CPU implicite.

Les gains MatMul précédents restent des mesures historiques, associées aux empreintes de cette campagne. Aucun gain du modèle complet n’est déduit de ces nouveaux tests de conformité.

Sémantiques vérifiées : [Softmax ONNX](https://onnx.ai/onnx/operators/onnx__Softmax.html), [LayerNormalization ONNX](https://onnx.ai/onnx/operators/onnx__LayerNormalization.html), [Gather ONNX](https://onnx.ai/onnx/operators/onnx__Gather.html).

## Mesures

Les [gains des kernels et de leur chaîne ONNX](MESURES-OPERATEURS.md) distinguent la résidence GPU de la lecture finale et utilisent le MatMul CPU optimisé pour la chaîne.
