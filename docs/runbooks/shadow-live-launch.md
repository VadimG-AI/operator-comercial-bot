# Shadow și lansare supravegheată

Acest runbook descrie porțile locale pentru lansare. Comenzile de mai jos nu
autorizează conectarea resurselor Skin Look, scrierea în Google Sheets sau
trimiterea mesajelor. Fiecare poartă reală cere aprobarea separată a
proprietarului înainte de executare.

## Stări și evidență obligatorie

Păstrează succesiunea:

`OFF → SHADOW → ORDER_WRITES → APPROVAL_LIVE → SUPERVISED_LIVE`

Pentru fiecare tranziție completează owner, timestamp, evidence link și
rollback state. Dacă lipsește oricare dintre ele, starea rămâne cea anterioară.

| Tranziție | Condiție de trecere | Owner | Timestamp | Evidence link | Rollback state |
|---|---|---|---|---|---|
| OFF → SHADOW (G4) | Aprobare separată; `SEND_MODE=shadow`; `AI_RASPUNDE=false`; `AI_INREGISTREAZA_COMENZI=false` |  |  |  | OFF |
| SHADOW → ORDER_WRITES (G5) | 30 conversații revizuite; zero hard failures; aprobare owner; ordine de test explicit aprobate |  |  |  | SHADOW |
| ORDER_WRITES → APPROVAL_LIVE (G6) | Scrierea de test verificată și oprită până la G6; aprobarea owner; controlul manual și emergency stop verificate |  |  |  | SHADOW |
| APPROVAL_LIVE → SUPERVISED_LIVE (G7) | 20 conversații cu aprobare individuală evaluate; aprobare owner; monitorizare live pregătită |  |  |  | APPROVAL_LIVE |

## G4 — SHADOW

1. Oprește-te înainte de conectarea resurselor reale Skin Look și cere aprobarea
   separată a proprietarului.
2. După aprobare, pornește shadow numai cu `SEND_MODE=shadow`,
   `AI_RASPUNDE=false` și `AI_INREGISTREAZA_COMENZI=false`.
3. Verifică pe durata eșantionului că există zero outbound replies și zero
   scrieri în Google Sheets real.
4. Revizuiește 30 de conversații cu
   `output/shadow-review-template.md`. Raportul nu conține provider IDs,
   telefoane, emailuri sau raw payload.
5. Treci la G5 numai dacă toate cele 30 au owner review, sunt zero hard
   failures și ownerul aprobă tranziția.

La orice încălcare, revino la `OFF`, păstrează inbound ingestion și documentează
dovada și cauza înainte de o nouă încercare.

## G5 — ORDER_WRITES

Începe numai după aprobarea tranziției SHADOW → ORDER_WRITES. Răspunsurile
rămân oprite. Folosește numai ordine de test aprobate explicit, verifică un
singur rând/grup pentru fiecare efect și execută rollback-ul documentat. După
probă, dezactivează din nou scrierea până la G6. Nu folosi comenzi reale ale
clienților ca date de test.

## G6 — APPROVAL_LIVE

Excepție executată la 28.10.2026: ownerul a delegat explicit aprobarea celor
19 răspunsuri rămase, cu plafon și audit per-reply. Lotul este încheiat la
20/20 conversații și autorizația celor 19 este consumată; nu se reutilizează
pentru alte trimiteri sau G7. Dovezi: `output/g6-delegated-19-acceptance-20261028.md`.

Începe numai după aprobarea tranziției ORDER_WRITES → APPROVAL_LIVE. Evaluează
20 de conversații în `output/live-20-review-template.md`; fiecare răspuns cere
aprobarea ownerului înainte de trimitere. Verifică preluarea manuală, confirmarea
comenzii doar după receipt-ul Google Sheets și emergency stop-ul. Fără aprobarea
ownerului, mesajul nu se trimite.

Ordinea sigură de activare este: publică runtime-ul verificat; setează
`SEND_MODE=approval` cu comutatorul runtime `AI_RASPUNDE=false`; verifică
health/coada/dashboardul; abia apoi ownerul pornește `AI_RASPUNDE` pentru pilot.
`AI_INREGISTREAZA_COMENZI` rămâne false până când există orchestration completă
pentru datele reale ale comenzii. În runtime-ul din 27.10.2026, `confirm_order`
și `handoff` trec fail-closed la `NEEDS_OPERATOR`, fără mesaj AI și fără comandă.
Aceste cazuri sunt finalizate manual și nu dovedesc automatizarea comenzilor.

## G7 — SUPERVISED_LIVE

Oprește-te înainte de tranziția APPROVAL_LIVE → SUPERVISED_LIVE și cere
aprobarea separată a proprietarului. După aprobare, ownerul activează
`SEND_MODE=live` și `AI_RASPUNDE=true` și monitorizează în timp real Meta
Business Suite și dashboardul.

La problemă: oprește răspunsurile înainte de următoarea trimitere, păstrează
inbound ingestion, clasifică cauza, adaugă un test de regresie, repară și rulează
testele taskului plus suita de 50 de dialoguri. Cere aprobarea ownerului înainte
de reluare.
