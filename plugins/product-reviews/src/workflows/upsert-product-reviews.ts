import { MedusaError } from "@medusajs/framework/utils";
import { transform } from "@medusajs/framework/workflows-sdk";
import { useQueryGraphStep } from "@medusajs/medusa/core-flows";
import type { OrderLineItemDTO, OrderWorkflowDTO } from "@medusajs/types";
import {
  type WorkflowData,
  WorkflowResponse,
  createWorkflow,
  when,
} from "@medusajs/workflows-sdk";
import type { ProductReview } from "../modules/product-review/types/common";
import { createProductReviewsWorkflow } from "./create-product-reviews";
import { updateProductReviewsWorkflow } from "./update-product-reviews";

export type UpsertProductReviewsWorkflowInput = {
  reviews: {
    order_id: string;
    order_line_item_id: string;
    rating: number;
    content: string;
    images: { url: string }[];
  }[];
  /** The signed-in customer, if any: only the customer who placed an order can edit its reviews. */
  customer_id?: string;
};

export const upsertProductReviewsWorkflow = createWorkflow(
  "upsert-product-reviews-workflow",
  (input: WorkflowData<UpsertProductReviewsWorkflowInput>) => {
    const orderIds = transform({ input }, ({ input }) => {
      return [...new Set(input.reviews.map((review) => review.order_id))];
    });

    const { data: orders } = useQueryGraphStep({
      entity: "order",
      fields: ["*", "shipping_address.*", "customer.*", "items.*", "items.product_review.*"],
      filters: {
        id: orderIds,
      },
    }) as { data: OrderWorkflowDTO[] };

    // The review <-> line item link is read-only and defined on the review, so line items don't expose
    // `product_review`: look up the existing reviews by their line item instead
    const lineItemIds = transform({ input }, ({ input }) => input.reviews.map((review) => review.order_line_item_id));

    const { data: existingReviews } = useQueryGraphStep({
      entity: "product_review",
      fields: ["id", "order_line_item_id"],
      filters: {
        order_line_item_id: lineItemIds,
      },
    }).config({ name: "get-existing-product-reviews" }) as { data: Pick<ProductReview, "id" | "order_line_item_id">[] };

    const inputs = transform({ orders, existingReviews, reviews: input.reviews, customerId: input.customer_id }, (values) => {
      const existingByLineItem = new Map(
        values.existingReviews.map((review) => [review.order_line_item_id, review])
      );
      const ordersMap = new Map(
        values.orders.map((order) => [order.id, order])
      );

      const matchedReviews = values.reviews.map((review) => {
        const { items, ...order } =
          ordersMap.get(review.order_id) || ({} as OrderWorkflowDTO);

        const lineItem = items?.find(
          (item) => item?.id === review.order_line_item_id
        );

        if (!lineItem) {
          throw new MedusaError(
            MedusaError.Types.INVALID_DATA,
            `Order line item ${review.order_line_item_id} not found in order ${review.order_id}`
          );
        }

        const existing = existingByLineItem.get(review.order_line_item_id);

        if (existing && (!values.customerId || order.customer_id !== values.customerId)) {
          throw new MedusaError(
            MedusaError.Types.NOT_ALLOWED,
            `Only the customer who placed order ${review.order_id} can edit its review`
          );
        }

        return {
          review,
          lineItem: lineItem as OrderLineItemDTO,
          existing,
          order,
        };
      });

      const getNameFromOrder = (order: Omit<OrderWorkflowDTO, "items">) => {
        return order.customer?.first_name
          ? `${order.customer.first_name} ${order.customer.last_name}`
          : order.shipping_address?.first_name
            ? `${order.shipping_address.first_name} ${order.shipping_address.last_name}`
            : undefined;
      };

      const create = matchedReviews
        .filter((review) => !review.existing)
        .map(({ review, lineItem, order }) => {
          return {
            email: order.email,
            name: getNameFromOrder(order),
            product_id: lineItem.product_id,
            order_id: review.order_id,
            order_line_item_id: review.order_line_item_id,
            rating: review.rating,
            content: review.content,
            images: review.images,
          };
        });

      const update = matchedReviews
        .filter((review) => review.existing)
        .map(({ review, existing }) => {
          return {
            id: existing!.id,
            rating: review.rating,
            content: review.content,
            images: review.images,
          };
        });

      return { create, update };
    });

    const createResult = when(inputs, ({ create }) => create.length > 0).then(
      () =>
        createProductReviewsWorkflow.runAsStep({
          input: { productReviews: inputs.create },
        })
    );

    const updateResult = when(inputs, ({ update }) => update.length > 0).then(
      () =>
        updateProductReviewsWorkflow.runAsStep({
          input: { productReviews: inputs.update },
        })
    );

    const results = transform(
      { createResult, updateResult },
      ({ createResult, updateResult }) => ({
        creates: createResult || [],
        updates: updateResult || [],
      })
    );

    return new WorkflowResponse(
      results as WorkflowData<{
        creates: ProductReview[];
        updates: ProductReview[];
      }>
    );
  }
);
