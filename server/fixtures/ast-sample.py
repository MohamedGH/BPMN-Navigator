class Order:
    def validate(self):
        return True

def process(order):
    if order.validate():
        return order.save()
    raise ValueError("invalid")
