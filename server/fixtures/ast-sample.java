package fixtures;
class Order {
  boolean validate() { return true; }
  void save() { }
  void process() {
    if (validate()) { save(); }
  }
}
