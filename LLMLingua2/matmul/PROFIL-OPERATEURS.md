# Profil des opérateurs LLMLingua-2 avec MatMul workers

Le modèle exact est exécuté par le runtime natif SpikyPanda. MatMul conserve le backend isolé à huit workers ; les autres kernels restent génériques. Un passage de chauffe puis un passage profilé sont exécutés pour une entrée courte et le batch 2 × 511. Chaque passage doit conserver exactement tous les logits de la référence JavaScript enregistrée.

Les temps sont mesurés autour de `execute` ou `executeAsync` de chaque nœud, en conservant son mode synchrone ou asynchrone. Ils incluent allocations, GC et attentes éventuelles pendant cet appel. Les métadonnées de formes sont collectées hors de ce chronomètre, mais dans la durée totale. Le reliquat inclut scheduler, transport interne, instrumentation et gestion mémoire ; il ne constitue pas une mesure exclusive du scheduler. Le temps des MatMul inclut leur préparation et l’attente des workers.

Ce profil diagnostique utilise une mesure par entrée, après chauffe. Les médianes du banc précédent restent dans [WORKERS-MODELE.md](WORKERS-MODELE.md). Chargement des poids, tokenisation et reconstruction sont exclus des durées.

## Batch 1 × 22

Durée totale : **11.438 s**. Temps dans les appels de nœuds : 11.359 s. Hors appels de nœuds : 0.078 s. Matérialisation finale : 0.000006 s.

| Opérateur | Appels | Temps (s) | Part du total | Éléments de sortie cumulés |
| --- | ---: | ---: | ---: | ---: |
| Transpose | 241 | 7.5787 | 66.3 % | 304,154,624 |
| MatMul | 193 | 2.3716 | 20.7 % | 5,592,620 |
| Add | 244 | 0.7484 | 6.5 % | 8,341,058 |
| Mul | 51 | 0.4083 | 3.6 % | 4,325,422 |
| Div | 48 | 0.1741 | 1.5 % | 2,348,544 |
| LayerNormalization | 49 | 0.0415 | 0.4 % | 1,103,872 |
| Erf | 24 | 0.0252 | 0.2 % | 2,162,688 |
| Softmax | 24 | 0.0040 | 0.0 % | 185,856 |
| Reshape | 97 | 0.0028 | 0.0 % | 2,162,690 |
| Unsqueeze | 368 | 0.0012 | 0.0 % | 410 |
| Gather | 197 | 0.0011 | 0.0 % | 67,778 |
| Constant | 671 | 0.0007 | 0.0 % | 1,184 |
| Concat | 97 | 0.0007 | 0.0 % | 362 |
| Shape | 195 | 0.0005 | 0.0 % | 629 |
| InitializerOrInput | 393 | 0.0002 | 0.0 % | 558,945,326 |
| Equal | 2 | 0.0001 | 0.0 % | 24 |
| Not | 1 | 0.0001 | 0.0 % | 22 |
| CumSum | 1 | 0.0001 | 0.0 % | 22 |
| Cast | 3 | 0.0001 | 0.0 % | 66 |
| Expand | 1 | 0.0001 | 0.0 % | 22 |
| ConstantOfShape | 1 | 0.0000 | 0.0 % | 2 |
| Slice | 1 | 0.0000 | 0.0 % | 22 |
| Where | 1 | 0.0000 | 0.0 % | 2 |
| Sub | 1 | 0.0000 | 0.0 % | 22 |

### Nœuds les plus coûteux

| Nœud | Opérateur | Entrées | Temps (s) |
| --- | --- | --- | ---: |
| /model/roberta/encoder/layer.11/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1434 |
| /model/roberta/encoder/layer.13/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1417 |
| /model/roberta/encoder/layer.2/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1365 |
| /model/roberta/encoder/layer.4/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1324 |
| /model/roberta/encoder/layer.19/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1310 |
| /model/roberta/encoder/layer.17/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1293 |
| /model/roberta/encoder/layer.12/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1267 |
| /model/roberta/encoder/layer.10/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1263 |
| /model/roberta/encoder/layer.20/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1261 |
| /model/roberta/encoder/layer.21/output/dense/Transpose_output_0 | Transpose | `[[1024, 4096]]` | 0.1255 |

### Origine des transpositions

| Origine | Appels | Temps (s) | Volume de sortie FP32 (Mio) |
| --- | ---: | ---: | ---: |
| Paramètres et constantes | 145 | 7.421 | 1152.0 |
| Activations dynamiques | 96 | 0.158 | 8.2 |

### Famille Add, Mul, Div

| Formes des opérandes | Appels | Temps (s) |
| --- | ---: | ---: |
| Broadcast de formes différentes | 169 | 0.478 |
| Un opérande scalaire | 99 | 0.470 |
| Deux formes identiques | 75 | 0.383 |

GC observé sur le thread principal : 381 événements, 0.141 s cumulées. Ce temps recouvre les appels de nœuds et/ou le runtime : il ne faut pas l’ajouter au total. Les GC des workers ne sont pas capturés.

Mémoire RSS aux frontières : 4.65 → 5.83 Gio. Ces instantanés ne mesurent pas le pic mémoire.

## Batch 2 × 511

Durée totale : **128.388 s**. Temps dans les appels de nœuds : 128.266 s. Hors appels de nœuds : 0.122 s. Matérialisation finale : 0.000191 s.

| Opérateur | Appels | Temps (s) | Part du total | Éléments de sortie cumulés |
| --- | ---: | ---: | ---: | ---: |
| Add | 244 | 51.8371 | 40.4 % | 579,387,130 |
| MatMul | 193 | 21.5106 | 16.8 % | 451,709,692 |
| Div | 48 | 19.9913 | 15.6 % | 301,007,616 |
| Transpose | 241 | 14.9466 | 11.6 % | 402,458,624 |
| Mul | 51 | 14.6601 | 11.4 % | 200,935,422 |
| LayerNormalization | 49 | 2.1250 | 1.7 % | 51,279,872 |
| Softmax | 24 | 1.9107 | 1.5 % | 200,540,928 |
| Erf | 24 | 1.1348 | 0.9 % | 100,466,688 |
| Reshape | 97 | 0.1375 | 0.1 % | 100,466,690 |
| Gather | 197 | 0.0042 | 0.0 % | 3,139,778 |
| Unsqueeze | 368 | 0.0025 | 0.0 % | 2,410 |
| ConstantOfShape | 1 | 0.0011 | 0.0 % | 2 |
| Constant | 671 | 0.0010 | 0.0 % | 1,184 |
| Concat | 97 | 0.0007 | 0.0 % | 362 |
| Shape | 195 | 0.0007 | 0.0 % | 629 |
| Equal | 2 | 0.0006 | 0.0 % | 1,024 |
| Cast | 3 | 0.0004 | 0.0 % | 3,066 |
| InitializerOrInput | 393 | 0.0003 | 0.0 % | 558,947,326 |
| Not | 1 | 0.0002 | 0.0 % | 1,022 |
| Sub | 1 | 0.0002 | 0.0 % | 1,022 |
| Expand | 1 | 0.0002 | 0.0 % | 1,022 |
| Where | 1 | 0.0001 | 0.0 % | 2 |
| Slice | 1 | 0.0001 | 0.0 % | 511 |
| CumSum | 1 | 0.0000 | 0.0 % | 1,022 |

### Nœuds les plus coûteux

| Nœud | Opérateur | Entrées | Temps (s) |
| --- | --- | --- | ---: |
| /model/roberta/encoder/layer.9/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 1.3367 |
| /model/roberta/encoder/layer.16/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 1.1601 |
| /model/roberta/encoder/layer.9/attention/self/Div_output_0 | Div | `[[2, 16, 511, 511], []]` | 1.0539 |
| /model/roberta/encoder/layer.1/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 1.0050 |
| /model/roberta/encoder/layer.14/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 1.0046 |
| /model/roberta/encoder/layer.0/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 1.0007 |
| /model/roberta/encoder/layer.15/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 0.9855 |
| /model/roberta/encoder/layer.5/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 0.9455 |
| /model/roberta/encoder/layer.10/attention/self/Add_output_0 | Add | `[[2, 16, 511, 511], [2, 1, 1, 511]]` | 0.9264 |
| /model/roberta/encoder/layer.1/attention/self/Div_output_0 | Div | `[[2, 16, 511, 511], []]` | 0.9248 |

### Origine des transpositions

| Origine | Appels | Temps (s) | Volume de sortie FP32 (Mio) |
| --- | ---: | ---: | ---: |
| Paramètres et constantes | 145 | 8.463 | 1152.0 |
| Activations dynamiques | 96 | 6.483 | 383.2 |

### Famille Add, Mul, Div

| Formes des opérandes | Appels | Temps (s) |
| --- | ---: | ---: |
| Broadcast de formes différentes | 169 | 40.576 |
| Un opérande scalaire | 99 | 31.031 |
| Deux formes identiques | 75 | 14.881 |

GC observé sur le thread principal : 5037 événements, 1.489 s cumulées. Ce temps recouvre les appels de nœuds et/ou le runtime : il ne faut pas l’ajouter au total. Les GC des workers ne sont pas capturés.

Mémoire RSS aux frontières : 12.87 → 16.82 Gio. Ces instantanés ne mesurent pas le pic mémoire.

## Priorités issues du profil

1. **Spécialiser le broadcast de Add, Div et Mul.** Sur le batch long, cette famille représente 86,49 s, soit 67,4 % du total. Le kernel actuel calcule deux index multidimensionnels par élément, même pour des formes identiques ou un scalaire. Des chemins directs, puis des boucles à strides précalculés pour le masque et les biais, sont les premiers candidats. Le profil mesure le temps complet de ces kernels ; il ne sépare pas encore la part de l’indexation de celle des accès mémoire et allocations.
2. **Réutiliser les transpositions constantes dans la session du backend.** Les 145 nœuds concernés coûtent 7,42 s sur l’entrée courte et 8,46 s sur l’entrée longue. Ils produisent 1152 Mio par passage. Le graphe et ses nœuds restent présents ; une réutilisation demande un contrat explicite d’immutabilité, de version et de durée de vie. Le packing de B constant par MatMul constitue une optimisation distincte, à coordonner avec cette préparation.
3. **Optimiser les transpositions dynamiques.** Elles coûtent 6,48 s sur le batch long. Examiner d’abord les permutations réelles et les boucles spécialisées, puis l’intérêt du parallélisme.
4. **Traiter ensuite LayerNormalization, Softmax et Erf.** Leurs coûts respectifs sur le batch long sont 2,13 s, 1,91 s et 1,13 s. Gather et les opérateurs de formes sont secondaires sur ces deux entrées.

Les priorités diffèrent selon l’entrée : les poids transposés dominent le texte court, les opérations élémentaires sur les activations dominent le long. Le reliquat hors appels de nœuds est de 0,078 s et 0,122 s ; ce passage ne désigne donc pas le scheduler comme le principal coût. Les durées GC observées recouvrent les autres mesures et restent partielles.

Ces optimisations sont proposées, pas implémentées par cette campagne. Toute variante devra conserver son backend isolé et être comparée à la référence générique sur les logits et les reconstructions.

## Reproduction et données

```powershell
node --max-old-space-size=12288 LLMLingua2/matmul/profile-model.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/matmul/report-profile.py
```

Les durées par nœud, formes, contrôles de fidélité, empreintes des sources, snapshots mémoire et événements GC sont conservés dans `results/workers-operator-profile.json`. Aucun kernel générique n’est modifié par ce profilage.
