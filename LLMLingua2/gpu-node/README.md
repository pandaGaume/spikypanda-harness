# MatMul natif Node et WebGPU

Deux backends isolés implémentent le même contrat `IComputeBackend`. La sélection du kernel utilise le registre ONNX existant. Le graphe conserve des `DeviceMatMulNode`, des liens ordinaires et une `Session` du Core ; les ressources GPU sont attachées au contexte de cette session.

- `backend.mjs` : `createNodeCudaBackend`, addon Node-API et kernel CUDA FP32 par tuiles 16 × 16. Réservé aux GPU NVIDIA, sans Python, PyTorch ou cuBLAS.
- `webgpu.backend.mjs` : `createNodeWebGpuBackend`, Dawn natif dans un worker Node. Il appelle le backend WebGPU générique de SpikyPanda et son shader WGSL par tuiles 8 × 8. Sous Windows, les tests utilisent D3D12, indépendamment de CUDA.
- `worker-backend.mjs` : transport commun par buffers binaires et références opaques. Les entrées et résultats peuvent rester sur le GPU entre deux nœuds ; `readTensor` matérialise explicitement un résultat CPU.

Le backend WebGPU générique accepte un `GPUDevice` fourni par l'environnement. Les wrappers Node restent ici. Le shader partagé est validé depuis Node/Dawn sur NVIDIA et Intel ; cette campagne ne valide pas encore son exécution dans un navigateur.

Les [mesures comparables au CPU optimisé](RESULTATS.md) incluent le runtime et la lecture finale du résultat. Elles portent sur MatMul, avec des entrées synthétiques, et ne mesurent pas LLMLingua-2 complet.

## Reproduire

Depuis la racine du harness, avec Core et ONNX compilés dans le dépôt SpikyPanda voisin :

```powershell
npm ci --prefix LLMLingua2/gpu-node --ignore-scripts
# CUDA uniquement : nécessite CUDA Toolkit, MSVC et les headers Node correspondants.
powershell -ExecutionPolicy Bypass -File LLMLingua2/gpu-node/build.ps1
node LLMLingua2/gpu-node/validate.mjs
node LLMLingua2/gpu-node/validate-webgpu.mjs high-performance
node LLMLingua2/gpu-node/validate-webgpu.mjs low-power
node LLMLingua2/gpu-node/benchmark-gain.mjs
```

`SPIKYPANDA_ROOT` permet de choisir un autre dépôt. `high-performance` et `low-power` sont des préférences : les fichiers JSON enregistrent l'adaptateur réellement sélectionné et refusent les adaptateurs logiciels. Le benchmark exige les deux chemins matériels disponibles sur cette machine et l'addon CUDA compilé. `build.ps1` cible par défaut `sm_89`, à adapter au GPU NVIDIA utilisé.

## Vérification et limites

Les suites CUDA et WebGPU couvrent dix configurations, dont vecteurs, broadcast de batch, dimensions non multiples des tuiles et tailles nulles. Elles vérifient une chaîne de deux MatMul sans retransfert intermédiaire, le passage explicite au CPU, deux sessions concurrentes, le rejet des allocations étrangères ou libérées et la libération de toutes les allocations.

Un backend accepte une opération à la fois. Des sessions simultanées utilisent des instances distinctes. `dispose()` ferme les ressources après arrêt du runtime. Le benchmark chauffe les chemins, alloue une sortie à chaque passage, puis effectue sept mesures. Les poids et entrées sont transférés avant le chronométrage ; leur coût figure séparément dans le JSON.

Le backend PyTorch complet existant reste dans [../gpu/README.md](../gpu/README.md). Cette expérimentation Node porte uniquement MatMul ; elle ne remplace pas les autres kernels du modèle.

Références des API : [Node-API](https://nodejs.org/api/n-api.html), [Dawn pour Node](https://github.com/dawn-gpu/node-webgpu).

## Opérateurs supplémentaires

Les [kernels WebGPU opérateur par opérateur](OPERATEURS-WEBGPU.md) étendent les activations, normalisations, permutations, indexations et changements de forme. Ils sont sélectionnés par le registre ONNX existant et validés sur NVIDIA et Intel avec une topologie déclarée en JSON.

## Modèle LLMLingua-2 complet

Les [mesures du modèle complet et de la compression en direct](LLMLINGUA2-MESURES.md) utilisent les poids exacts du modèle préparé dans un graphe natif, avec conformité sur les neuf batches et les huit textes compressés.
