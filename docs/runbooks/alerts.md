# Alerte operaționale

## Ce se salvează

Panoul și baza de date primesc numai codul alertei, severitatea, tipul și identificatorul tehnic al entității. Telefonul, adresa și corpul mesajelor nu intră în evenimentele de alertă.

Aceeași alertă activă este deduplicată timp de 15 minute. Trecerea la starea rezolvată produce un singur eveniment de revenire.

## Canal extern

În P0 nu este configurat automat niciun bot Telegram și niciun cont de e-mail. Canalul extern se adaugă numai după alegerea și aprobarea proprietarului în Planul 05.

## Verificare

1. Verifică în panou codul și starea alertei.
2. Confirmă că evenimentul nu conține telefon, adresă sau textul conversației.
3. Pentru o alertă critică, oprește `AI_RASPUNDE`, investighează cauza și reactivează doar după verificarea recuperării.
