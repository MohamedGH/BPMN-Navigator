namespace Fixtures;
public class Order {
    public bool Validate() => true;
    public async System.Threading.Tasks.Task SaveAsync() { await System.Threading.Tasks.Task.Yield(); }
    public async System.Threading.Tasks.Task ProcessAsync() {
        if (Validate()) await SaveAsync();
    }
}
