// the socket server joins sockets to them (API)
// the event relay emits to them (worker). A typo on one side would silently send to nobody.
const rooms = {
    user: (userId: string) => `user:${userId}`,
    restaurant: (restaurantId: string) => `restaurant:${restaurantId}`,
    order: (orderId: string) => `order:${orderId}`,
    admins: 'admins',
} as const;

export { rooms };