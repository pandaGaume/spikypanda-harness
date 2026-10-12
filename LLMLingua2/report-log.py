"""Aggregate local compression measurements without mixing tokenizers."""
import json
import re
import statistics
from pathlib import Path
from prepare import ROOT, write_json
import tiktoken

def main():
    dest=ROOT/'industrial-prompts'
    corpus=json.loads((dest/'corpus.json').read_text(encoding='utf-8'))
    cuda=json.loads((dest/'cuda.json').read_text(encoding='utf-8'))
    webgpu=json.loads((dest/'webgpu.json').read_text(encoding='utf-8'))
    calls=corpus['calls']; rows=cuda['measurements']
    assert len(rows)==len(calls)==45
    raw=Path(corpus['log']).read_text(encoding='utf-8')
    blocks=re.findall(r'<details><summary><b>(system prompt|tools \(\d+\))</b> \(sha256 ([a-f0-9]+).*?</summary>\s*`{3,}(?:json)?\n(.*?)\n`{3,}',raw,re.S)
    definitions={sha: text if kind=='system prompt' else json.dumps(json.loads(text),ensure_ascii=False,separators=(',',':')) for kind,sha,text in blocks}
    enc=tiktoken.get_encoding('cl100k_base')
    token_count=lambda s:len(enc.encode(s))
    budgets=[]
    bodies=list(re.finditer(r'^### Language model call (\d+): .*?\n(.*?)(?=^### Language model call |\Z)',raw,re.M|re.S))
    for call,match in zip(calls,bodies):
        body=match[2].split('**answer**:')[0]
        system=re.search(r'(?:<b>system prompt</b>|\*\*system prompt\*\*).*?sha256 ([a-f0-9]+)',body)
        tools=re.search(r'(?:<b>tools \(\d+\)</b>|\*\*tools \(\d+\)\*\*).*?sha256 ([a-f0-9]+)',body)
        assert system and tools,call['call']
        preserved=definitions[system[1]]+'\n\n'+definitions[tools[1]]+'\n\n'+call['messages']['1']['content']
        row=next(r for r in rows if r['call']==call['call'])
        budgets.append({'call':call['call'],'preserved_proxy_tokens':token_count(preserved),'preserved_bytes':len(preserved.encode('utf-8')),
                        'dynamic_input_proxy_tokens':row['input_proxy_tokens'],'dynamic_output_proxy_tokens':row['output_proxy_tokens'],
                        'dynamic_input_bytes':row['input_bytes'],'dynamic_output_bytes':row['output_bytes']})
    total=lambda data,key:sum(v[key] for v in data)
    summary={'calls':45,'provider_prompt_tokens':total(calls,'provider_prompt_tokens'),'provider_cached_tokens':total(calls,'provider_cached_tokens'),
             'provider_completion_tokens':total(calls,'completion_tokens'),'provider_reasoning_tokens':total(calls,'reasoning_tokens'),
             'llm_seconds_sum':total(calls,'llm_seconds'),'llm_seconds_median':statistics.median(c['llm_seconds'] for c in calls),
             'dynamic_input_proxy_tokens':total(rows,'input_proxy_tokens'),'dynamic_output_proxy_tokens':total(rows,'output_proxy_tokens'),
             'dynamic_input_bytes':total(rows,'input_bytes'),'dynamic_output_bytes':total(rows,'output_bytes'),
             'cuda_compression_seconds_sum':total(rows,'median_seconds'),'cuda_compression_seconds_median':statistics.median(r['median_seconds'] for r in rows),
             'original_state_json_parseable':sum(r['original_state_json_parseable'] for r in rows),
             'compressed_state_json_parseable':sum(r['compressed_state_json_parseable'] for r in rows),
             'preserved_proxy_tokens':total(budgets,'preserved_proxy_tokens'),'preserved_bytes':total(budgets,'preserved_bytes'),
             'full_budget_policy':'system + compact tool schemas + stable task preserved; only subsequent message contents compressed; additive content counts exclude chat wrappers',
             'token_proxy':'cl100k_base, not the Nemotron tokenizer','budgets':budgets,'webgpu':webgpu['measurements']}
    write_json(dest/'summary.json',summary)
    dynamic_reduction=100*(1-summary['dynamic_output_proxy_tokens']/summary['dynamic_input_proxy_tokens'])
    full_before=summary['preserved_proxy_tokens']+summary['dynamic_input_proxy_tokens']
    full_after=summary['preserved_proxy_tokens']+summary['dynamic_output_proxy_tokens']
    table=[]
    for gpu in webgpu['measurements']:
        ref=next(r for r in rows if r['call']==gpu['call'])
        call=next(c for c in calls if c['call']==gpu['call'])
        table.append(f"| {gpu['call']} | {gpu['input_proxy_tokens']:,} | {gpu['output_proxy_tokens']:,} | {ref['median_seconds']:.2f} s | {gpu['median_seconds']:.2f} s | {call['llm_seconds']:.2f} s |")
    document=f'''# LLMLingua-2 sur les contextes industriels du harness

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
  **{dynamic_reduction:.1f} % de réduction**.
- Texte dynamique UTF-8 : **1 089 569 → 631 592 octets**, soit 42,0 % de réduction.
- En conservant le système, les schémas d'outils et la demande initiale :
  **{full_before:,} → {full_after:,} tokens de contenu estimés**, soit
  **{100*(1-full_after/full_before):.1f} % de réduction** de ce budget textuel total.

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
{chr(10).join(table)}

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
Le démarrage est exclu : {cuda['setup_seconds_excluded']:.2f} s en CUDA et
{webgpu['setup_seconds_excluded']:.2f} s pour la pipeline et le service WebGPU.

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
'''
    (dest/'README.md').write_text(document,encoding='utf-8')
    # Keep exact source strings after JSON decoding, without literal U+2014.
    for path in dest.glob('*.json'):
        content=path.read_text(encoding='utf-8')
        path.write_text(content.replace(chr(0x2014),'\\u2014'),encoding='utf-8')
    print(json.dumps({k:v for k,v in summary.items() if k not in ['budgets','webgpu']},indent=2))
    print('Representative WebGPU:',[(r['call'],r['median_seconds'],r['exact_cuda_text_match']) for r in webgpu['measurements']])

if __name__=='__main__':main()
