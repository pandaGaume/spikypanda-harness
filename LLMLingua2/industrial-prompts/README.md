# LLMLingua-2 sur les contextes industriels du harness

Mesure du 11 octobre 2026, sur les 45 appels du log
`commissioning-example-20261010-220350-ck0b/log.md`.

## Conclusion

La compression directe des états actuels réduit leur volume, mais ne convient
pas au chemin synchrone du harness : les trois contextes mesurés en WebGPU
coûtent davantage à compresser que la durée complète de leur appel LLM original.
Les 45 états JSON initialement lisibles deviennent tous non lisibles comme JSON.
Le résultat est une expérience de réduction de texte, pas une validation de
comportement équivalent du reasoner.

## Taille

- Contextes dynamiques : **283 673 → 164 534 tokens cl100k_base**, soit
  **42.0 % de réduction**.
- Texte dynamique UTF-8 : **1 089 569 → 631 592 octets**, soit 42,0 % de réduction.
- En conservant le système, les schémas d'outils et la demande initiale :
  **509,027 → 389,888 tokens de contenu estimés**, soit
  **23.4 % de réduction** de ce budget textuel total.

Ces comptes cl100k_base sont ceux employés par LLMLingua pour ses statistiques.
Ils ne sont pas des comptes Nemotron. Le budget total additionne les contenus
et les schémas JSON compacts, sans les enveloppes de messages du fournisseur.
Les octets concernent le texte décodé, pas la taille du fichier JSON de résultats.

Le serveur rapporte réellement **589 479 tokens d'entrée**, dont **182 784
servis depuis le cache (31,0 %)**. Il rapporte également 116 936 tokens de sortie,
dont 74 304 de raisonnement. Ces chiffres décrivent les appels originaux ;
aucun appel externe avec un prompt compressé n'a été effectué.

## Vitesse

| Appel | Contexte avant, tokens de mesure | Après | PyTorch CUDA officiel | Graphe SpikyPanda WebGPU | Appel LLM original |
|---|---:|---:|---:|---:|---:|
| 1 | 1,168 | 644 | 0.61 s | 5.70 s | 1.59 s |
| 45 | 5,789 | 3,313 | 2.52 s | 24.99 s | 2.86 s |
| 32 | 13,416 | 8,074 | 6.36 s | 67.68 s | 2.06 s |

Les trois cas correspondent aux contextes minimum, médian et maximum selon
cl100k_base. La mesure WebGPU est la médiane de trois compressions réelles.
La référence CUDA est une compression par contexte, après un échauffement court.
Elle utilise le modèle officiel PyTorch directement, pas l'addon Node MatMul.
Les deux campagnes sont exécutées successivement sur la RTX 4050 Laptop.

Sur les 45 contextes, CUDA officiel cumule **132,07 s**, avec une médiane de
**2,64 s**. Les appels LLM originaux cumulent **348,765 s**, avec une médiane
de **3,319 s**. On ne peut pas déduire une vitesse d'ingestion du LLM de ces
durées : elles incluent attente, raisonnement et génération de la réponse.

Les durées de compression incluent tokenisation, découpage, inférence réelle
et reconstruction. Poids résidents, FP32, batch maximal de deux tranches,
objectif `rate=0.5`, `force_reserve_digit=True`. Les états longs nécessitent
plusieurs inférences sur les tranches du Transformer ; une mesure d'un seul
batch ne représente donc pas une compression complète de ces contextes.
Le démarrage est exclu : 4.25 s en CUDA et
19.95 s pour la pipeline et le service WebGPU.

La compression économise potentiellement une partie de l'ingestion des entrées.
Elle ne supprime pas automatiquement le coût des sorties ni du raisonnement.
Le maintien des composants stables vise à préserver le préfixe ; le comportement
du cache après compression n'a pas été mesuré côté fournisseur.

Pour amortir la compression sur N réutilisations, il faut que le temps économisé
par appel dépasse `temps_compression / N`, à qualité acceptable. Pour le contexte
médian, 100 réutilisations ramèneraient ce coût WebGPU à environ 0,25 s par usage.
Cela ne démontre pas que l'ingestion du LLM économiserait effectivement 0,25 s.

## Structure et fidélité

Les textes finaux des trois cas WebGPU sont identiques à leur référence CUDA.
Cela valide leur concordance de reconstruction pour ces cas, pas la préservation
de toutes les informations originales.

La conservation des chiffres ne conserve pas les identifiants : dans l'appel 1,
`DSP.Sensor:transducer` devient `DSP:transducer` et `Logic.Time:timeline` devient
`.Time:timeline`. La ponctuation JSON et des associations entre champs sont
également supprimées. Ce mode de compression ne doit donc pas être appliqué
tel quel aux états structurés, types de nœuds, contrats ou données de mesure.
L'effet sur les décisions et appels d'outils du LLM n'a pas été testé.

## Cas d'usage à distinguer

LLMLingua-2 peut être intéressant pour des documents narratifs préparés une fois,
puis réutilisés, ou pour faire tenir un contexte dans une fenêtre limitée.
Son indépendance vis-à-vis de la question permet une compression documentaire
en amont : [publication LLMLingua-2](https://aclanthology.org/2024.findings-acl.57/).
La bibliothèque expose aussi des zones à préserver :
[documentation](https://github.com/microsoft/LLMLingua/blob/main/DOCUMENT.md).
Cette compression sélective n'est pas mesurée ici.

Pour le harness actuel, examiner d'abord les répétitions de contenu et la
sélection déterministe des informations utiles, en conservant les contrats et
l'état exact. Un éventuel slot LLMLingua relèverait de la préparation de prose
documentaire réutilisable, avec un original accessible et une validation métier.

## Reproduction et traces

Depuis la racine du dépôt, exécuter successivement :

```powershell
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/measure-log.py --backend cuda
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/measure-log.py --backend webgpu
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/report-log.py
```

`corpus.json` contient les messages reconstruits et le SHA-256 du log.
`cuda.json` contient les 45 sorties et chronométrages ; `webgpu.json` les trois
cas répétés, leur concordance CUDA et les métadonnées du runtime.
`summary.json` conserve les budgets de chaque appel et les totaux.
Le modèle et son export exact sont ceux déjà validés dans `LLMLingua2`.
Le log source et le code du harness n'ont pas été modifiés.
