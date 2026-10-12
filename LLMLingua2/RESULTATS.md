# Résultats de validation de LLMLingua-2

Le modèle XLM-RoBERTa large complet passe les 8 scénarios de compression sur ONNX Runtime et SpikyPanda. Les 9 entrées distinctes proviennent de la pipeline officielle LLMLingua 0.2.2. Les textes compressés et tous les autres champs de résultat sont identiques à la référence PyTorch.

## Modèle vérifié

Checkpoint : `microsoft/llmlingua-2-xlm-roberta-large-meetingbank`, révision `ebaba9b0e874dadd3003ffcff828e4397e568089`. Les 391 tenseurs entraînés sont identiques bit à bit à Safetensors. L'export FP32 opset 17 contient 2511 opérateurs ONNX, 391 tenseurs de paramètres et 23 types d'opérateurs. Le graphe natif ajoute les sources de poids et les deux entrées.

Le tokenizer passe de 250 002 à 250 102 entrées par ajout de 100 tokens réservés. Le checkpoint possède déjà leurs embeddings entraînés. Le rechargement du tokenizer exporté conserve vocabulaire, tokens spéciaux, identifiants, padding, troncature et encodage des textes testés.

## Résultats numériques

Les tolérances sont absolue et relative de 0.0005. Aucune classe ne change sur les positions actives. La référence PyTorch utilise les batches officiels à 512 positions ; le suffixe droit commun masqué est retiré avant exécution des deux backends.

| Batch et séquence | Tokens actifs | Erreur max ONNX Runtime | Erreur max SpikyPanda | ONNX Runtime en s | SpikyPanda en s |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 x 22 | 22 | 1.03e-05 | 8.34e-06 | 0.068 | 20.2 |
| 1 x 23 | 23 | 4.77e-06 | 7.39e-06 | 0.055 | 22.2 |
| 1 x 23 | 23 | 2.34e-05 | 1.14e-05 | 0.058 | 22.5 |
| 3 x 9 | 25 | 1.13e-05 | 1.45e-05 | 0.053 | 24.2 |
| 3 x 15 | 31 | 5.06e-05 | 2.78e-05 | 0.065 | 34.6 |
| 2 x 9 | 16 | 1.96e-05 | 6.62e-05 | 0.034 | 19.1 |
| 1 x 16 | 16 | 7.39e-06 | 4.77e-06 | 0.033 | 18.2 |
| 1 x 16 | 16 | 1.67e-05 | 5.91e-05 | 0.033 | 18.0 |
| 2 x 511 | 564 | 1.67e-05 | 1.54e-05 | 1.169 | 661.5 |

Ces durées correspondent au matériel et aux backends du manifeste, après chargement des poids. Le backend générique JavaScript démontre la fidélité du graphe, mais sa latence est élevée pour une compression interactive. Un backend accéléré par kernel pourra être enregistré via le registre ONNX existant tout en conservant la topologie native.

## Reconstruction et budget

Les huit sorties complètes, dont les étiquettes de mots, sont identiques sur les deux backends. La sélection des contextes, l'agrégation des sous-tokens, les mots imposés, les chiffres, la suppression des répétitions et le découpage long utilisent les fonctions originales de LLMLingua.

Le budget est mesuré avec `cl100k_base`, comme la référence. Ces nombres ne constituent pas une mesure du tokenizer du futur reasoner.

| Scénario | Tokens d'origine | Tokens compressés |
| --- | ---: | ---: |
| francais | 23 | 11 |
| english | 17 | 8 |
| forced-words-digits | 31 | 14 |
| multilingual-batch | 22 | 10 |
| context-selection | 20 | 5 |
| word-first-target-budget | 13 | 7 |
| forced-consecutive | 17 | 8 |
| chunking-over-512 | 491 | 191 |

Le scénario long contient 560 sous-tokens XLM-RoBERTa avant découpage, puis deux segments. Le batch natif atteint 511 positions et reste comparé au passage officiel à 512 positions.

## Anomalies de la pipeline amont

La conformité mesurée conserve deux comportements de LLMLingua 0.2.2 : son dataset utilise par défaut les tokens spéciaux BERT, convertis en identifiant inconnu 3 par XLM-RoBERTa ; la reconstruction des mots imposés peut supprimer un espace, ici `Préserverdiagnostic industriel`. Les corriger modifierait la référence textuelle et demande une validation distincte.

## Artefacts et intégration

Le checkpoint, l'export et le tokenizer sont présents dans ce dossier. `results/manifest.json` et `results/artifact-verification.json` identifient leurs empreintes. `results/native-runtime.json` identifie les sources du runtime. Les logits, identifiants, sous-tokens, masques et sorties complètes sont conservés dans `results/`.

Le modèle est exécuté par les kernels natifs du graphe SpikyPanda. La préparation des textes et leur reconstruction restent dans le banc Python. Leur raccordement au graphe du harness et aux contextes des runtimes constitue l'étape d'intégration suivante.
