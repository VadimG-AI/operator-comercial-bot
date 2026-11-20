export interface ShopifyOrder {
  payload: unknown;
  cursor: Date;
  pageComplete: boolean;
}

export interface ShopifyClient {
  listOrdersUpdatedSince(cursor: Date): AsyncIterable<ShopifyOrder>;
}

interface GraphQlResponse {
  data?: {
    orders?: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{
        legacyResourceId: string;
        createdAt: string;
        updatedAt: string;
        customAttributes: Array<{ key: string; value: string }>;
        shippingAddress: null | {
          firstName?: string;
          lastName?: string;
          phone?: string;
          address1?: string;
          address2?: string;
          city?: string;
        };
        lineItems: {
          nodes: Array<{
            name: string;
            quantity: number;
            sku?: string;
            originalUnitPriceSet: { shopMoney: { amount: string } };
          }>;
        };
      }>;
    };
  };
  errors?: unknown;
}

export class ShopifyGraphQlClient implements ShopifyClient {
  constructor(
    private readonly shopDomain: string,
    private readonly accessToken: string,
    private readonly apiVersion: string,
  ) {}

  async *listOrdersUpdatedSince(cursor: Date): AsyncIterable<ShopifyOrder> {
    let after: string | null = null;
    do {
      const response = await fetch(
        `https://${this.shopDomain}/admin/api/${this.apiVersion}/graphql.json`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-shopify-access-token": this.accessToken,
          },
          body: JSON.stringify({
            query: `query OrdersUpdatedSince($query: String!, $after: String) {
              orders(first: 100, after: $after, query: $query, sortKey: UPDATED_AT) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  legacyResourceId createdAt updatedAt
                  customAttributes { key value }
                  shippingAddress { firstName lastName phone address1 address2 city }
                  lineItems(first: 100) {
                    nodes { name quantity sku originalUnitPriceSet { shopMoney { amount } } }
                  }
                }
              }
            }`,
            variables: {
              query: `updated_at:>=${cursor.toISOString()}`,
              after,
            },
          }),
        },
      );
      if (!response.ok) throw new Error(`shopify_graphql_http_${response.status}`);
      const body = (await response.json()) as GraphQlResponse;
      if (body.errors !== undefined || body.data?.orders === undefined) {
        throw new Error("shopify_graphql_invalid_response");
      }
      const { nodes, pageInfo } = body.data.orders;
      for (const [index, node] of nodes.entries()) {
        const address = node.shippingAddress;
        yield {
          cursor: new Date(node.updatedAt),
          pageComplete: index === nodes.length - 1,
          payload: {
            id: node.legacyResourceId,
            created_at: node.createdAt,
            note_attributes: node.customAttributes.map((attribute) => ({
              name: attribute.key,
              value: attribute.value,
            })),
            shipping_address: {
              first_name: address?.firstName,
              last_name: address?.lastName,
              phone: address?.phone,
              address1: address?.address1,
              address2: address?.address2,
              city: address?.city,
            },
            line_items: node.lineItems.nodes.map((item) => ({
              sku: item.sku,
              name: item.name,
              quantity: item.quantity,
              price: item.originalUnitPriceSet.shopMoney.amount,
            })),
          },
        };
      }
      after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (after !== null);
  }
}
