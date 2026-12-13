export interface Order { id: string; valid(): boolean; save(): Promise<void>; items: Item[] }
export interface Item { validate(): void }
export async function processOrder(order: Order): Promise<void> {
  if (!order.valid()) throw new Error('invalid order');
  for (const item of order.items) item.validate();
  await order.save();
}
