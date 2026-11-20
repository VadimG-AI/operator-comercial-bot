# Rollback

## Declanșatoare

- health/readiness eșuează după deploy;
- loginul sau oprirea rapidă nu funcționează;
- evenimente duplicate, coadă blocată sau efect extern duplicat;
- migrație incompatibilă, pierdere de date sau alertă critică repetată;
- smoke testul nu trece integral.

## Procedură

1. Oprește imediat `AI_RASPUNDE` și `AI_INREGISTREAZA_COMENZI`; păstrează recepția inbound dacă este sigură.
2. Salvează logurile, starea cozii, digestul curent și ora incidentului fără PII în alertă.
3. Repornește serviciile cu digestul imuabil anterior verificat.
4. Nu face downgrade automat al bazei. Imaginea anterioară poate reveni numai dacă migrațiile noi sunt backward-compatible.
5. Dacă schema nu este compatibilă, menține mutațiile oprite și restaurează numai într-o bază separată pentru analiză; orice restaurare peste producție cere decizie explicită.
6. Rulează smoke testul, verifică idempotența/coada și confirmă ambele comutatoare false.
7. Redeschide traficul numai după dovada health + dashboard + inbound fără efect extern.

## Închidere incident

Documentează cauza, digesturile înainte/după, verificările și ce a rămas neconfirmat. Nu relansa shadow/live în aceeași acțiune de rollback.
