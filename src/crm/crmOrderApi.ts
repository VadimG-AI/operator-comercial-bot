/**
 * B05 pas 3: ce folosesc rutele HTTP ale formularului „Comandă nouă”: crearea comenzii și cele două căutări, cu
 * dreptul fiecărui cont verificat prin `can(...)` (matricea din `permissions.ts`), nu prin numele rolului.
 *
 *  - crearea: `order.create` pe pagina aleasă (operatorul numai pe a lui);
 *  - clientul după telefon: `customer.search_phone`; telefonul apare numai cu `order.view_phone`;
 *  - produsele: oricine poate crea comenzi;
 *  - (pas 4) lista comenzilor și fișa comenzii, numai citire: drepturile le verifică `crmOrderQueries.ts`.
 */
import type { Pool } from "pg";

import {
  getOrderDetail,
  listOrders,
  type OrderDetailOutcome,
  type OrderListOutcome,
} from "./crmOrderQueries.js";
import {
  searchCatalogProducts,
  searchCustomerByPhone,
  type CatalogProductView,
  type CustomerSearchResult,
} from "./crmSearch.js";
import type { CrmSheetWriter } from "./crmSheetWriter.js";
import {
  CrmOrderError,
  createCrmOrder,
  creatablePages,
  type CrmOrderResult,
  type CrmOrderUser,
} from "./orderCreation.js";
import { changeOrderStatus, type ChangeStatusResult } from "./orderStatusService.js";
import { can, isCrmPage } from "./permissions.js";

export interface CrmOrderApi {
  createOrder(user: CrmOrderUser, body: unknown): Promise<CrmOrderResult>;
  searchCustomer(user: CrmOrderUser, phone: string): Promise<CustomerSearchResult>;
  searchProducts(user: CrmOrderUser, query: string): Promise<CatalogProductView[]>;
  /** Lista comenzilor vizibile contului; `query` e query string-ul cererii, validat de serviciu. */
  listOrders(user: CrmOrderUser, query: unknown): Promise<OrderListOutcome>;
  /** Fișa unei comenzi după ID-ul intern (UUID). */
  getOrder(user: CrmOrderUser, id: string): Promise<OrderDetailOutcome>;
  /** B05 pas 5: schimbă statusul comenzii (`{ action, idempotencyKey }`) și îl pune în coada de scriere în foaie. */
  changeStatus(user: CrmOrderUser, id: string, body: unknown): Promise<ChangeStatusResult>;
}

export function createCrmOrderApi(deps: {
  pool: Pool;
  writer: CrmSheetWriter;
  now?: () => Date;
}): CrmOrderApi {
  return {
    createOrder: (user, body) =>
      createCrmOrder(
        { pool: deps.pool, writer: deps.writer, ...(deps.now === undefined ? {} : { now: deps.now }) },
        user,
        body,
      ),

    async searchCustomer(user, phone) {
      if (!can(user, "customer.search_phone")) {
        throw new CrmOrderError("forbidden", "Nu ai dreptul să cauți clienți după telefon.");
      }
      // Telefonul e vizibil numai cu `order.view_phone`; operatorul îl are pe pagina lui, restul pe oricare.
      const includePhone = can(user, "order.view_phone", { page: isCrmPage(user.page) ? user.page : "Skin Look" });
      return searchCustomerByPhone(deps.pool, phone, { includePhone });
    },

    async searchProducts(user, query) {
      if (creatablePages(user).length === 0) {
        throw new CrmOrderError("forbidden", "Nu ai dreptul să creezi comenzi.");
      }
      return searchCatalogProducts(deps.pool, query);
    },

    listOrders: (user, query) => listOrders(deps.pool, user, query),

    getOrder: (user, id) => getOrderDetail(deps.pool, user, id),

    // API-ul nu scrie în foaie: salvează schimbarea și o pune în coadă; o scrie bucla `crm:import --loop`.
    changeStatus: (user, id, body) =>
      changeOrderStatus({ pool: deps.pool, sheetConfigured: (page) => deps.writer.hasSheetId(page) }, user, id, body),
  };
}
