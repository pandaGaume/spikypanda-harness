# Préoptimisation du modèle : transpositions constantes

## Contrat natif

```typescript
export interface IOptimizer<TGraph = IRuntimeGraph> {
    optimize(graph: TGraph): TGraph;
}
```

Le contrat est dans `packages/dev/core/src/graph/graph.optimizer.ts` et exporté par Core. L’implémentation rend un graphe distinct et ne modifie pas l’entrée. Les collections topologiques sont recréées ; les payloads inchangés peuvent être partagés en lecture. Le type par défaut est le graphe runtime natif ; une passe de compilation peut travailler sur une autre représentation de graphe existante.

La première passe est `OnnxConstantTransposeOptimizer implements IOptimizer<OnnxParseResult>`, dans le module ONNX. Elle reçoit le graphe ONNX parsé, prépare les données constantes, puis rend le graphe ONNX transformé avant sa matérialisation par `OnnxGraphBuilder`. Le cœur de la transformation est TypeScript, sans accès direct au système de fichiers. Les poids externes sont obtenus par un resolver fourni par l’hôte.

Le nom IOptimizer était déjà utilisé par le contrat d’apprentissage numérique. À la racine de Core, IOptimizer désigne maintenant le contrat de graphe et ITrainingOptimizer désigne l’ancien contrat numérique. Le nom historique demeure dans ses modules neuronaux. Les consommateurs qui importaient l’ancien IOptimizer depuis la racine doivent passer à ITrainingOptimizer ; c’est un changement de typage public.

## Transformation

Chaque Transpose standard dont l’entrée est un initializer constant ou un Constant tensor est remplacé par un initializer portant le nom de sa sortie et les données transposées. Les consommateurs gardent ce nom de tenseur, leur producteur devient l’initializer préparé. Les sources devenues inutiles sont supprimées ; les poids partagés et les sorties publiques sont conservés.

Les initializers déclarés comme entrées du graphe restent modifiables et ne sont pas repliés. Les opérateurs de domaines personnalisés et les transpositions dynamiques restent inchangés. Les chaînes de transpositions constantes sont traitées. Les types fixes supportés sont copiés par leurs octets, sans conversion numérique ; les types non supportés restent hors de cette passe.

Les 145 transpositions constantes de LLMLingua-2 disparaissent. Il reste 96 transpositions d’activations. Le modèle passe de 2511 à 2366 opérateurs ONNX, soit 2904 à 2759 nœuds natifs après matérialisation. Le nombre d’initializers reste 391 et le fichier de poids reste à 2235781128 octets : les poids préparés remplacent les poids inutilisés.

## Résidence et artefacts

Le modèle préparé est sauvegardé dans `exports/preoptimized/model.onnx` et `exports/preoptimized/weights.bin`. L’export original reste la référence. Le runtime charge les initializers déjà orientés ; aucun calcul de transposition constante ni cache Transpose n’est nécessaire pour ce modèle. Le banc vérifie explicitement zéro appel ayant activé ce cache. Les 2,25 Gio de buffers de cache de transposition par session sont donc évités.

Les données des initializers résident dans les nœuds sources du graphe chargé. Cette campagne ne mesure pas des sessions concurrentes. Le packing spécifique du backend MatMul workers reste effectué à chaque appel ; il n’est pas inclus dans cette passe ONNX et constitue une préparation supplémentaire à traiter.

Le writer ONNX natif actuel ne conserve pas tous les champs requis par cet export. L’hôte Python applique donc le plan produit par la passe native au ModelProto original : opérateurs restants, attributs, opsets et dimensions symboliques sont conservés. Il écrit les descripteurs de poids externes préparés. Python ne décide pas quelles transpositions replier.

## Fidélité et mesures

237 tests passent dans huit suites ciblées, et la compilation Core/ONNX passe. Le contrôle ONNX du fichier préparé passe. Une vérification indépendante NumPy compare bit à bit les 391 tenseurs finaux aux tenseurs originaux ou à leur permutation attendue. Les neuf batches de l’inférence native conservent exactement les logits JS de référence, chauffe comprise, et les huit reconstructions officielles sont identiques. Le fichier sauvegardé passe aussi les neuf batches avec ONNX Runtime CPU, passes automatiques désactivées (`ORT_DISABLE_ALL`), dans la tolérance PyTorch de 5e-4 et sans changement de classe.

Une chauffe et trois mesures par batch, médiane retenue. Les campagnes précédentes sont conservées ; les ratios comparent des passages successifs. Durées d’inférence et de matérialisation des logits, hors préparation du modèle, chargement, tokenisation et reconstruction.

| Entrée | Modèle avec cache Transpose (s) | Modèle préoptimisé (s) | Gain |
| --- | ---: | ---: | ---: |
| 1 × 22 | 4.964 | 2.778 | 1.79 |
| 1 × 23 | 7.632 | 2.864 | 2.66 |
| 1 × 23 | 3.996 | 2.832 | 1.41 |
| 3 × 9 | 3.925 | 2.898 | 1.35 |
| 3 × 15 | 4.556 | 3.561 | 1.28 |
| 2 × 9 | 3.792 | 2.797 | 1.36 |
| 1 × 16 | 3.508 | 2.944 | 1.19 |
| 1 × 16 | 3.468 | 2.811 | 1.23 |
| 2 × 511 | 46.605 | 36.050 | 1.29 |

Mesures longues : 38.369 s, 36.050 s, 35.786 s.

## Reproduction

Compiler Core et ONNX puis :

```powershell
node --max-old-space-size=8192 LLMLingua2/optimization/prepare-model.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/optimization/save-model.py
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/optimization/validate-export.py
node --max-old-space-size=12288 LLMLingua2/matmul/run-model-preoptimized.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-preoptimized
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/optimization/report.py
```

Le plan et les traces de transformations sont dans `results/preoptimization-plan.json`, la vérification du modèle dans `results/preoptimized-model.json`, les mesures dans `results/preoptimized-model-benchmark.json`, les logits dans `results/spikypanda-preoptimized.json`, et les reconstructions dans `results/reconstructed-spikypanda-preoptimized.json`. La campagne enregistre les empreintes de ses sources et du manifeste du modèle exécuté.

Les tests de la passe couvrent conservation de l’entrée, équivalence avec l’inférence native, idempotence, poids partagés, frontières publiques, entrées modifiables, domaines personnalisés, chaînes, Constant tensors, permutations invalides, données externes, NaN et zéro négatif, entiers au-delà de la précision Float64, vues non alignées et dimensions nulles.

Le backend MatMul utilisé reste Node workers. Cette campagne ne constitue pas une validation WebGPU, ni une qualification de production de la chaîne complète.
