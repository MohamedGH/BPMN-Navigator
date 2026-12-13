#include <string>
class Order {
public:
  bool validate() const { return true; }
};
void process(Order& order) {
  if (order.validate()) { /* business step */ }
}
